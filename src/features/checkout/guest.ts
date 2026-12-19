import { wholeEpochSeconds } from "../../shared/clock.js";
import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import { catalogItemIdOf, isRecord, jsonBytes, sortedKeys } from "../../shared/record.js";
import { failGuestCheckout as fail, GuestCheckoutError, guestCheckoutErrorMessage } from "./errors.js";
import { activeAttemptReviewToken, cartInput, computeReviewedCartToken, currentAttempt, startCheckout, reconcileCheckout, REVIEW_TOKEN_PATTERN } from "./orchestrate.js";
import { quoteCatalogBasket } from "../storefront-availability/kernel/index.js";
import { resolveCatalogVariantMember, variantSelections } from "../catalog/kernel/index.js";
import { authorizeGuestCapability, CART_SECONDS, fenceCartKey, mintGuestCapability, readGuestCapabilityHeader } from "./capability.js";
import { projectGuestCheckout, projectPreparedGuestCheckout } from "./project.js";
import { createCheckoutStore } from "./storage.js";
import { sha256Hex } from "../../shared/secret.js";
import { reconcilePaymentWakes } from "./wake.js";
import { resolveTrustedSiteOrigin } from "./site-scope.js";
import {
  CheckoutContactError,
  validateContactRequirements,
  type CheckoutContactRequirements,
} from "../checkout-contact/index.js";
import type {
  CartAttributes,
  CartLine,
  CheckoutAttempt,
  CheckoutRecord,
  GuestCheckoutHostOptions,
  GuestCheckoutResult,
  GuestCheckoutRuntime,
} from "./types.js";
import type { CommercePaymentWakePort } from "./wake.js";
import type { StorageCollection } from "emdash";

function asObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) fail("INVALID_CART");
  return value as Record<string, unknown>;
}

export function admitGuestCheckoutPrepareInput(raw: unknown): void {
  const input = raw === undefined ? {} : asObject(raw);
  if (Object.keys(input).length !== 0) fail("INVALID_CART");
}

/** Checkout starts from the cart record; the browser sends no lines (commerce-server-cart-20261113). */
/** `news`: the shopper ticked "Email me with news and offers" (commerce-abandoned-cart-email-20261122). */
/** `addons`: only the store's own code sends add-on answers, through the add-ons door (commerce-addons-door-20261124). */
/** `reviewToken`: the shopper's review fingerprint; omitted keeps pre-upgrade storefronts working, malformed is refused. */
export function admitGuestCheckoutStartInput(raw: unknown, door?: boolean): void {
  const { news, reviewToken, ...input } = asObject(raw);
  if (news !== undefined && news !== true) fail("INVALID_CART");
  if (reviewToken !== undefined && (typeof reviewToken !== "string" || !REVIEW_TOKEN_PATTERN.test(reviewToken))) fail("INVALID_CART");
  if (!["", "contact", ...(door ? ["addons", "addons,contact"] : [])].includes(sortedKeys(input))) fail("INVALID_CART");
}

/** A shopper who stopped cart reminder emails is kept by their email's hash. */
export const stopKey = (email: string) => sha256Hex(email.trim().toLowerCase());

/** Live lines: none once the cart is 30 days untouched (commerce-cart-expiry-20261113) or its order is paid. */
export function cartLines(record: CheckoutRecord | undefined, now: number): CartLine[] {
  return record?.cart && now < +record.cartExpires! && currentAttempt(record.attempts)?.phase !== "paid" ? record.cart.lines : [];
}

/** The cart's attributes within their limits (commerce-cart-attributes-order-paid-20261123), or the whole write is refused. */
function cartAttributes(bag: unknown): CartAttributes {
  if (!isRecord(bag) || Object.keys(bag).length > 10 || jsonBytes(bag) > 1000 ||
      !Object.entries(bag).every(([key, value]) => /^(?!dinkus_|_)[a-z0-9_.-]{1,40}$/.test(key) && typeof value === "string" && value.length < 256)) fail("INVALID_CART");
  return bag as CartAttributes;
}

async function cartLine(catalog: GuestCheckoutRuntime["catalog"]["catalog"], line: unknown): Promise<CartLine> {
  if (!isRecord(line)) fail("INVALID_CART");
  const keys = sortedKeys(line);
  if (keys === "catalogItemId,quantity") return line as unknown as CartLine;
  const { productId, options, quantity } = line as { productId: unknown; options: unknown; quantity: unknown };
  if (keys !== "options,productId,quantity" || typeof productId !== "string" || !isRecord(options)) fail("INVALID_CART");
  // Commerce picks the variant from the chosen option labels (template-cart-size-picker-20261113).
  const product = (await resolveCatalogVariantMember(catalog, productId))?.product;
  const member = product?.members.find(m => m.selections.length === Object.keys(options).length &&
    variantSelections(product, m).every(s => options[s.optionLabel] === s.valueLabel));
  return member ? { catalogItemId: member.catalogItemId, quantity: quantity as number } : fail("PRODUCT_UNAVAILABLE");
}

/**
 * Read the cart (`{}`) or replace it whole (`{lines, version}`, plus `key` for an agent retry and `attributes`
 * for the store's own facts). A stale version changes nothing (commerce-cart-agent-writes-20261113).
 */
export async function cartGuestCheckout(
  runtime: GuestCheckoutRuntime,
  input: unknown,
  headers?: Headers | Record<string, string>,
  stops?: Pick<StorageCollection<{ at: string }>, "put">,
): Promise<GuestCheckoutResult> {
  try {
    const raw = input === undefined ? {} : asObject(input);
    // `attributes` rides only on a replace: the pattern drops it before `key` or `lines`, never before `stop`.
    const keys = sortedKeys(raw).replace(/^attributes,(?!s)/, "");
    if (!["", "stop", "lines,version", "key,lines,version"].includes(keys) || keys === "stop" && raw.stop !== true) fail("INVALID_CART");
    const authorized = await authorizeGuestCapability(runtime, readGuestCapabilityHeader(headers));
    const store = createCheckoutStore(runtime.carts);
    const now = nowSeconds(runtime);
    const stored = await store.read(authorized.cartId);
    // The cart email's key answers and writes only for the record read here; its writes are conditional on it.
    fenceCartKey(authorized, stored?.record, now);
    const { lines, version, key, attributes } = raw as { lines: unknown; version: unknown; key?: unknown; attributes?: unknown };
    let writeQuote: Awaited<ReturnType<typeof quoteCatalogBasket>> | undefined;
    let wroteLines: CartLine[] | undefined;
    let saved = stored;
    if (!keys) {
      // A read is also the status check: it runs Commerce's payment check on the newest attempt.
      const newest = stored?.record.attempts.at(-1);
      if (newest && paymentsReady(runtime.host)) {
        await reconcileCheckout(executionOf(runtime), authorized.cartId, newest.attemptId, undefined, stored);
        if (newest.phase !== "paid" && newest.phase !== "released") {
          saved = await store.read(authorized.cartId);
          fenceCartKey(authorized, saved?.record, now);
        }
      }
    } else if (keys === "stop") {
      // The reminder email's stop link: no more cart reminders to the address that email went to.
      await stops!.put(authorized.emailHash ?? fail("CHECKOUT_NOT_FOUND"), { at: String(now) });
    } else if (key === undefined || key !== stored?.record.cart?.key) {
      const attempt = currentAttempt(stored?.record.attempts);
      if (attempt && attempt.phase !== "released") fail("CHECKOUT_FROZEN");
      // The 100-line cap comes before any catalog read.
      if (!Array.isArray(lines) || lines.length > 100 || key !== undefined && (typeof key !== "string" || key.length > 128)) fail("INVALID_CART");
      const bag = attributes === undefined ? undefined : cartAttributes(attributes);
      if (version !== (stored?.version ?? null)) fail("CONTENTION");
      const catalogSeen = new Map<string, ReturnType<typeof runtime.catalog.catalog.get>>();
      const catalog = lines.length ? {
        ...runtime.catalog,
        catalog: {
          ...runtime.catalog.catalog,
          get: (id: string) => {
            let p = catalogSeen.get(id);
            if (!p) { p = runtime.catalog.catalog.get(id); catalogSeen.set(id, p); }
            return p;
          },
        },
      } : runtime.catalog;
      const merged = lines.length ? cartInput(await Promise.all(lines.map(line => cartLine(catalog.catalog, line)))) : [];
      // Stock is checked again when checkout starts; any refusal here reads as unavailable.
      writeQuote = await quoteCatalogBasket(catalog, merged.map(catalogItemIdOf),
        { resolveProvider: runtime.host.resolveAvailabilityProvider });
      if (!writeQuote.ok) fail("PRODUCT_UNAVAILABLE");
      wroteLines = merged;
      if (!await store.compareAndSet(authorized.cartId, stored?.version ?? null, {
        ...stored?.record, attempts: stored?.record.attempts ?? [], cart: { lines: merged, ...(key ? { key } : {}) }, ...(bag ? { attributes: bag } : {}), cartExpires: String(now + CART_SECONDS),
      })) fail("CONTENTION");
      saved = await store.read(authorized.cartId);
      fenceCartKey(authorized, saved?.record, now);
    }
    // Project checkout and cart version from the same record on both reads and writes.
    // A wake may have paid an earlier attempt, or another tab may have started a retry.
    const keptAttempt = currentAttempt(saved?.record.attempts);
    const checkout = keptAttempt ? projectGuestCheckout(keptAttempt, !keys ? nowSeconds(runtime) : now) : projectPreparedGuestCheckout();
    // The cart key's holder also sees where Orders has the order now (commerce-guest-order-status-20261115).
    const kept = checkout.order && await runtime.paidOrders?.status?.(checkout.order.orderId).catch(() => null);
    if (kept) Object.assign(checkout.order!, kept);
    const live = cartLines(saved?.record, now);
    let reviewToken: string | undefined;
    if (keys !== "stop") {
      try {
        if (keptAttempt && keptAttempt.phase !== "released" && keptAttempt.phase !== "paid") {
          reviewToken = keptAttempt.reviewToken ?? await activeAttemptReviewToken(saved?.version ?? null, keptAttempt, runtime.pricing);
        } else if (live.length) {
          const quoted = writeQuote?.ok && wroteLines && JSON.stringify(live) === JSON.stringify(wroteLines)
            ? writeQuote
            : await quoteCatalogBasket(runtime.catalog, live.map(catalogItemIdOf),
                { resolveProvider: runtime.host.resolveAvailabilityProvider });
          if (quoted.ok) {
            const shipsGoods = quoted.lines.some(line => line.fulfillment === "physical");
            const shipping = shipsGoods && runtime.pricing ? await runtime.pricing.resolveShippingConfiguration() : undefined;
            if (!shipsGoods || !runtime.pricing || shipping) {
              reviewToken = await computeReviewedCartToken(
                saved?.version ?? null,
                live,
                quoted.lines.map(q => q.unitPrice?.minor),
                shipping ?? undefined,
              );
            }
          }
        }
      } catch { /* best-effort review fingerprint; cart read stays available */ }
    }
    return {
      ok: true, capabilityId: authorized.capabilityId, checkout,
      cart: { lines: live, ...(saved?.record.attributes ? { attributes: saved.record.attributes } : {}), version: saved?.version ?? null, expiresAt: +(saved?.record.cartExpires ?? now + CART_SECONDS) },
      ...(reviewToken ? { reviewToken } : {}),
    };
  } catch (error) {
    return guestSafeResult(error);
  }
}

export function admitGuestCheckoutStatusInput(raw: unknown): { attemptId?: string } {
  const input = raw === undefined ? {} : asObject(raw);
  const keys = sortedKeys(input);
  if (keys === "") return {};
  if (keys !== "wake" && keys !== "attemptId" && keys !== "attemptId,wake") fail("INVALID_CART");
  if (keys.includes("wake") && input.wake !== true) fail("INVALID_CART");
  if (!keys.includes("attemptId")) return {};
  if (typeof input.attemptId !== "string" || !input.attemptId.trim() ||
      input.attemptId.length > 256) fail("INVALID_CART");
  return { attemptId: input.attemptId.trim() };
}

function contactRequirements(
  runtime: GuestCheckoutRuntime,
): Promise<CheckoutContactRequirements> {
  if (!runtime.host.loadCheckoutContactRequirements) {
    return Promise.reject(new CheckoutContactError("REQUIREMENTS_UNAVAILABLE"));
  }
  return runtime.host.loadCheckoutContactRequirements().then(value => validateContactRequirements(value, false)).catch((error) => {
    if (error instanceof CheckoutContactError) throw error;
    throw new CheckoutContactError("REQUIREMENTS_UNAVAILABLE");
  });
}

function mapCheckoutError(error: unknown): never {
  if (error instanceof GuestCheckoutError) throw error;
  if (error instanceof CheckoutContactError) {
    if (error.code === "REQUIREMENTS_UNAVAILABLE") fail("UNAVAILABLE");
    fail("INVALID_CART", error.message);
  }
  const message = error instanceof Error ? error.message : "";
  if (/Reviewed cart mismatch/i.test(message)) fail("REVIEWED_CART_MISMATCH");
  if (/Invalid cart|Invalid quantity|Zero-total/i.test(message)) fail("INVALID_CART");
  if (/frozen/i.test(message)) fail("CHECKOUT_FROZEN");
  if (/Retry requires/i.test(message)) fail("RETRY_REQUIRED");
  if (/Retry checkout not found|Checkout not found/i.test(message)) fail("CHECKOUT_NOT_FOUND");
  if (/Product unavailable|Product unpriced/i.test(message)) fail("PRODUCT_UNAVAILABLE");
  if (!REGISTRY_BUILD && /Inventory/i.test(message)) fail("INVENTORY_UNAVAILABLE");
  if (/Payment binding/i.test(message)) fail("PAYMENTS_UNAVAILABLE");
  if (/contention/i.test(message)) fail("CONTENTION");
  fail("UNAVAILABLE");
}

function paymentsReady(host: GuestCheckoutHostOptions): boolean {
  return Boolean(host.paymentBindingRef?.trim() && host.resolvePayments);
}

export function executionOf(runtime: GuestCheckoutRuntime) {
  if (!paymentsReady(runtime.host)) fail("PAYMENTS_UNAVAILABLE");
  return {
    store: createCheckoutStore(runtime.carts),
    catalog: runtime.catalog,
    availability: { resolveProvider: runtime.host.resolveAvailabilityProvider },
    // Checkout reserves stock only for a managed item, which the Registry build never has.
    resolveInventory: !REGISTRY_BUILD && runtime.host.resolveInventory || (async () => null),
    paymentAssociations: runtime.paymentAssociations,
    paymentBindingRef: runtime.host.paymentBindingRef!.trim(),
    paymentMode: runtime.host.paymentMode,
    resolvePayments: runtime.host.resolvePayments!,
    createAttemptId: runtime.host.createAttemptId,
    now: runtime.host.now,
    loadCheckoutContactRequirements: runtime.host.loadCheckoutContactRequirements,
    pricing: runtime.pricing,
    paidOrders: runtime.paidOrders,
  };
}

/**
 * Trusted host-only wake seam. The caller supplies a Payments-owned list/ack
 * port; Commerce supplies its bound storage and canonical order writer.
 */
export async function reconcileGuestPaymentWakes(
  runtime: GuestCheckoutRuntime,
  wakes: CommercePaymentWakePort,
  signal?: AbortSignal,
) {
  const resolved = resolveTrustedSiteOrigin({
    constructorSiteUrl: runtime.constructorSiteUrl ?? runtime.host.siteUrl,
    runtimeSiteUrl: runtime.runtimeSiteUrl ?? runtime.siteUrl,
    topLevelSiteUrl: runtime.topLevelSiteUrl ?? runtime.host.topLevelSiteUrl,
    checkoutSiteUrl: runtime.checkoutSiteUrl ?? runtime.host.checkoutSiteUrl,
  });
  if (!resolved.ok || runtime.siteUrl !== resolved.origin ||
      !runtime.paymentAssociations || !paymentsReady(runtime.host)) {
    fail("UNAVAILABLE");
  }
  return reconcilePaymentWakes(executionOf(runtime), runtime.paymentAssociations, wakes, signal);
}

function nowSeconds(runtime: GuestCheckoutRuntime): number {
  return runtime.host.now?.() ?? wholeEpochSeconds();
}

/**
 * Checks the newest attempt, which may still hold a payment session, then answers with the current one: an earlier
 * attempt paid late stays the current one. The checked copy goes last, so it wins over its stale stored self.
 */
const checkNewest = async (
  runtime: GuestCheckoutRuntime,
  cartId: string,
  stored: { version: string; record: CheckoutRecord },
) =>
  currentAttempt([...stored.record.attempts, await reconcileCheckout(executionOf(runtime), cartId, stored.record.attempts.at(-1)!.attemptId, undefined, stored)])!;

function checkoutFailure(code: GuestCheckoutError["code"], message: string): GuestCheckoutResult {
  return { ok: false, error: { code, message } };
}

function guestSafeError(error: GuestCheckoutError): GuestCheckoutResult {
  return checkoutFailure(error.code, error.message);
}

function guestSafeResult(error: unknown): GuestCheckoutResult {
  if (error instanceof GuestCheckoutError) return guestSafeError(error);
  try {
    mapCheckoutError(error);
  } catch (mapped) {
    if (mapped instanceof GuestCheckoutError) return guestSafeError(mapped);
  }
  return guestCheckoutFailure("UNAVAILABLE");
}

export async function prepareGuestCheckout(
  runtime: GuestCheckoutRuntime,
  input?: unknown,
): Promise<GuestCheckoutResult> {
  try {
    admitGuestCheckoutPrepareInput(input);
    const requirements = await contactRequirements(runtime);
    const minted = await mintGuestCapability(runtime);
    return {
      ok: true,
      capabilityId: minted.record.capabilityId,
      capability: minted.presentation,
      contactRequirements: { requirePhoneNumber: requirements.requirePhoneNumber },
      checkout: projectPreparedGuestCheckout(),
    };
  } catch (error) {
    return guestSafeResult(error);
  }
}

function projected(capabilityId: string, attempt: CheckoutAttempt | undefined, now: number): GuestCheckoutResult {
  return { ok: true, capabilityId, checkout: projectGuestCheckout(attempt, now) };
}

export async function startGuestCheckout(
  runtime: GuestCheckoutRuntime,
  input: unknown,
  headers?: Headers | Record<string, string>,
  door?: boolean,
): Promise<GuestCheckoutResult> {
  try {
    admitGuestCheckoutStartInput(input, door);
    const { news, reviewToken, ...rest } = input as Record<string, unknown>;
    const authorized = await authorizeGuestCapability(
      runtime,
      readGuestCapabilityHeader(headers),
    );
    if (!paymentsReady(runtime.host)) fail("PAYMENTS_UNAVAILABLE");
    const store = createCheckoutStore(runtime.carts);
    const existing = await store.read(authorized.cartId);
    const previous = existing ? currentAttempt(existing.record.attempts) : undefined;
    const retryAfter =
      previous?.phase === "released" ? previous.attemptId : undefined;
    const currentNow = nowSeconds(runtime);
    // An open or paid attempt replays its own frozen lines; otherwise the live cart is bought.
    const lines = previous && !retryAfter ? previous.cart : cartLines(existing?.record, currentNow);
    if (!lines.length) fail("INVALID_CART");
    const attempt = await startCheckout(
      executionOf(runtime),
      authorized.cartId,
      { ...rest, lines },
      retryAfter,
      true,
      { remindAt: String(currentNow + 36_000), news: news as true | undefined },
      record => fenceCartKey(authorized, record, currentNow),
      reviewToken as string | undefined,
    );
    return projected(authorized.capabilityId, attempt, currentNow);
  } catch (error) {
    return guestSafeResult(error);
  }
}

export async function statusGuestCheckout(
  runtime: GuestCheckoutRuntime,
  input: unknown,
  headers?: Headers | Record<string, string>,
): Promise<GuestCheckoutResult> {
  try {
    const admitted = admitGuestCheckoutStatusInput(input);
    const authorized = await authorizeGuestCapability(
      runtime,
      readGuestCapabilityHeader(headers),
    );
    const currentNow = nowSeconds(runtime);
    const stored = await createCheckoutStore(runtime.carts).read(authorized.cartId);
    fenceCartKey(authorized, stored?.record, currentNow);
    if (!paymentsReady(runtime.host)) {
      return projected(authorized.capabilityId, currentAttempt(stored?.record.attempts ?? []), currentNow);
    }
    // Validation can reject start before any attempt is saved. Observe that
    // absence without minting a new capability or creating a payment session.
    if (!stored?.record.attempts.length && admitted.attemptId === undefined) {
      return { ok: true, capabilityId: authorized.capabilityId, checkout: projectPreparedGuestCheckout() };
    }
    const current = currentAttempt(stored?.record.attempts ?? []);
    if (!current) fail("CHECKOUT_NOT_FOUND");
    const hinted = admitted.attemptId ?? "";
    if (hinted && !stored?.record.attempts.some((attempt) => attempt.attemptId === hinted)) {
      fail("CHECKOUT_NOT_FOUND");
    }
    const attempt = hinted
      ? await reconcileCheckout(executionOf(runtime), authorized.cartId, hinted, undefined, stored)
      : await checkNewest(runtime, authorized.cartId, stored!);
    return projected(authorized.capabilityId, attempt, currentNow);
  } catch (error) {
    return guestSafeResult(error);
  }
}

export function guestCheckoutFailure(
  code: GuestCheckoutError["code"],
): GuestCheckoutResult {
  return checkoutFailure(code, guestCheckoutErrorMessage(code));
}
