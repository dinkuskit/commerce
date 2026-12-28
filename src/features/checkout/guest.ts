import { wholeEpochSeconds } from "../../shared/clock.js";
import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import { catalogItemIdOf, isRecord, jsonBytes, sortedKeys } from "../../shared/record.js";
import { failGuestCheckout as fail, GuestCheckoutError, guestCheckoutErrorMessage } from "./errors.js";
import { activeAttemptReviewToken, cartInput, computeReviewedCartToken, currentAttempt, paidOf, pendingExternalReleases, startCheckout, reconcileCheckout, REVIEW_TOKEN_PATTERN, type StartCheckoutExtra } from "./orchestrate.js";
import { quoteCatalogBasket } from "../storefront-availability/kernel/index.js";
import { normalizeMoney, parseMinorUnits, rememberReads, resolveCatalogVariantMember, variantSelections, type Money } from "../catalog/kernel/index.js";
import { authorizeGuestCapability, CART_SECONDS, fenceCartKey, mintGuestCapability, readGuestCapabilityHeader } from "./capability.js";
import { earliestHoldVerificationAt, projectGuestCheckout, projectPreparedGuestCheckout, type ProjectCheckoutContext } from "./project.js";
import { canSupersede, isInst, lockOf } from "./host-services.js";
import { createCheckoutStore } from "./storage.js";
import { sha256Hex } from "../../shared/secret.js";
import { CheckoutContactError, validateContactRequirements, type CheckoutContactRequirements } from "../checkout-contact/index.js";
import type {
  CartAttributes, CartLine, CheckoutAttempt, CheckoutInstrument, CheckoutPinnedHolds, CheckoutRecord,
  GuestCheckoutErrorCode, GuestCheckoutErrorDetail, GuestCheckoutHostOptions, GuestCheckoutResult, GuestCheckoutRuntime,
} from "./types.js";
import type { StorageCollection } from "emdash";

const IDEM = (v: unknown): v is string => typeof v === "string" && /^[!-~]{1,128}$/.test(v);
const MINOR = (v: unknown): v is string => typeof v === "string" && /^(0|[1-9][0-9]{0,15})$/.test(v);
const isPinned = (v: unknown): v is CheckoutPinnedHolds => isRecord(v) && Object.keys(v).every(k => (k === "couponRef" || k === "stockRef") && IDEM(v[k]));
const isCancelling = (p: CheckoutAttempt["phase"]) => p === "cancelling" || p === "releasing";

function asObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) fail("INVALID_CART");
  return value as Record<string, unknown>;
}

export function admitGuestCheckoutPrepareInput(raw: unknown): void {
  if (Object.keys(raw === undefined ? {} : asObject(raw)).length) fail("INVALID_CART");
}

export function admitGuestCheckoutStartInput(raw: unknown, door?: boolean): void {
  const { news, reviewToken: rt, expectedAttemptId: ea, expectedCartVersion: ev, idempotencyKey: ik, displayedTotal: dt, instrument: inst, couponDeadlineAt: cd, pinnedHolds: ph, ...rest } = asObject(raw);
  const rk = sortedKeys(rest);
  if (news !== undefined && news !== true || rt !== undefined && (typeof rt !== "string" || !REVIEW_TOKEN_PATTERN.test(rt)) ||
    ea != null && !IDEM(ea) || ev != null && typeof ev !== "string" || ik !== undefined && !IDEM(ik) || dt !== undefined && !MINOR(dt) ||
    (inst !== undefined && (!door || !isInst(inst))) || (cd !== undefined && (!door || !Number.isFinite(cd))) ||
    (ph !== undefined && (!door || !isPinned(ph))) ||
    rk !== "" && rk !== "contact" && (!door || rk !== "addons" && rk !== "addons,contact")) fail("INVALID_CART");
}

export const stopKey = (email: string) => sha256Hex(email.trim().toLowerCase());

export function cartLines(record: CheckoutRecord | undefined, now: number): CartLine[] {
  return record?.cart && now < +record.cartExpires! && !record.paymentWinner && currentAttempt(record.attempts, record.paymentWinner)?.phase !== "paid" ? record.cart.lines : [];
}

function cartAttributes(bag: unknown): CartAttributes {
  if (!isRecord(bag) || Object.keys(bag).length > 10 || jsonBytes(bag) > 1000 ||
      !Object.entries(bag).every(([k, v]) => /^(?!dinkus_|_)[a-z0-9_.-]{1,40}$/.test(k) && typeof v === "string" && v.length < 256)) fail("INVALID_CART");
  return bag as CartAttributes;
}

async function cartLine(catalog: GuestCheckoutRuntime["catalog"]["catalog"], line: unknown): Promise<CartLine> {
  if (!isRecord(line)) fail("INVALID_CART");
  const keys = sortedKeys(line);
  if (keys === "catalogItemId,quantity") return line as unknown as CartLine;
  const { productId, options, quantity } = line as { productId: unknown; options: unknown; quantity: unknown };
  if (keys !== "options,productId,quantity" || typeof productId !== "string" || !isRecord(options)) fail("INVALID_CART");
  const product = (await resolveCatalogVariantMember(catalog, productId))?.product;
  const member = product?.members.find(m => m.selections.length === Object.keys(options).length &&
    variantSelections(product, m).every(s => options[s.optionLabel] === s.valueLabel));
  return member ? { catalogItemId: member.catalogItemId, quantity: quantity as number } : fail("PRODUCT_UNAVAILABLE");
}

function conflict(code: GuestCheckoutErrorCode, attemptId: string | null, cartVersion: string | null, earliestVerificationAt?: number): never {
  const retryGuidance = code === "ALREADY_PAID" ? "order" : code === "CHECKOUT_FROZEN" ? "cancel" : code === "COUPON_WINDOW_TOO_SHORT" ? "coupon" : code === "ATTEMPT_MISMATCH" ? "reload" : "wait";
  fail(code, undefined, { attemptId, cartVersion, retryGuidance, ...earliestVerificationAt !== undefined && { earliestVerificationAt } });
}

const nowSeconds = (runtime: GuestCheckoutRuntime) => runtime.host.now?.() ?? wholeEpochSeconds();

async function openCart(runtime: GuestCheckoutRuntime, headers?: Headers | Record<string, string>) {
  return { auth: await authorizeGuestCapability(runtime, readGuestCapabilityHeader(headers)), store: createCheckoutStore(runtime.carts), now: nowSeconds(runtime) };
}

/** Shared D12 conflict ladder for bound Continue and Cancel. Returns the matched active attempt. */
function requireBoundActive(
  stored: { version: string; record: CheckoutRecord } | null,
  ea: unknown, ev: unknown, ik: unknown,
): { active: CheckoutAttempt; v: string; stored: { version: string; record: CheckoutRecord } } {
  const v = stored?.version ?? null, paid = paidOf(stored?.record);
  if (paid) conflict("ALREADY_PAID", paid.attemptId, v);
  const active = currentAttempt(stored?.record.attempts, stored?.record.paymentWinner);
  const activeId = active && active.phase !== "released" ? active.attemptId : null;
  if (!stored || !active || !activeId || ea !== activeId || ev !== v || !IDEM(ik)) conflict("ATTEMPT_MISMATCH", activeId, v);
  if (active.inFlight) conflict("PAYMENT_IN_FLIGHT", active.attemptId, v);
  return { active, v: stored.version, stored };
}

export async function cartGuestCheckout(
  runtime: GuestCheckoutRuntime,
  input: unknown,
  headers?: Headers | Record<string, string>,
  stops?: Pick<StorageCollection<{ at: string }>, "put">,
): Promise<GuestCheckoutResult> {
  try {
    const raw = input === undefined ? {} : asObject(input);
    if ("cancel" in raw && ("lines" in raw || "attributes" in raw)) conflict("CHECKOUT_FROZEN", null, null);
    const readOnly = raw.readOnly === true && sortedKeys(raw) === "readOnly";
    const keys = readOnly ? "" : sortedKeys(raw).replace(/^attributes,(?!s)/, "");
    if (!readOnly && (keys !== "" && keys !== "stop" && keys !== "lines,version" && keys !== "key,lines,version" || keys === "stop" && raw.stop !== true)) fail("INVALID_CART");
    const { auth, store, now } = await openCart(runtime, headers), stored = await store.read(auth.cartId);
    fenceCartKey(auth, stored?.record, now);
    const { lines, version, key, attributes } = raw as { lines: unknown; version: unknown; key?: unknown; attributes?: unknown };
    let writeQuote: Awaited<ReturnType<typeof quoteCatalogBasket>> | undefined, saved = stored;
    if (!keys) {
      if (!readOnly) {
        const newest = stored?.record.attempts.at(-1);
        if (newest && paymentsReady(runtime.host)) {
          await reconcileCheckout(executionOf(runtime), auth.cartId, newest.attemptId, undefined, stored);
          if (newest.phase !== "paid" && newest.phase !== "released") {
            saved = await store.read(auth.cartId);
            fenceCartKey(auth, saved?.record, now);
          }
        }
      }
    } else if (keys === "stop") {
      await stops!.put(auth.emailHash ?? fail("CHECKOUT_NOT_FOUND"), { at: String(now) });
    } else if (key === undefined || key !== stored?.record.cart?.key) {
      const paid = paidOf(stored?.record), attempt = currentAttempt(stored?.record.attempts, stored?.record.paymentWinner), v = stored?.version ?? null;
      if (paid && runtime.host.capabilities?.boundForms) conflict("ALREADY_PAID", paid.attemptId, v);
      if (attempt && attempt.phase !== "released") conflict(attempt.inFlight ? "PAYMENT_IN_FLIGHT" : isCancelling(attempt.phase) ? "CANCEL_IN_PROGRESS" : "CHECKOUT_FROZEN", attempt.attemptId, v);
      if (!Array.isArray(lines) || lines.length > 100 || key !== undefined && (typeof key !== "string" || key.length > 128)) fail("INVALID_CART");
      const bag = attributes === undefined ? undefined : cartAttributes(attributes);
      if (version !== v) fail("CONTENTION");
      const reads = rememberReads({ catalog: runtime.catalog.catalog }), catalog = { ...runtime.catalog, ...reads.storage } as typeof runtime.catalog;
      await reads.prefetch("catalog", lines.flatMap(line => isRecord(line) && typeof line.productId === "string" ? [line.productId] : []));
      const merged = lines.length ? cartInput(await Promise.all(lines.map(line => cartLine(catalog.catalog, line)))) : [];
      writeQuote = await quoteCatalogBasket(catalog, merged.map(catalogItemIdOf), { resolveProvider: runtime.host.resolveAvailabilityProvider });
      if (!writeQuote.ok) fail("PRODUCT_UNAVAILABLE");
      if (!await store.compareAndSet(auth.cartId, v, {
        ...stored?.record, attempts: stored?.record.attempts ?? [], cart: { lines: merged, ...key && { key } }, ...bag && { attributes: bag }, cartExpires: String(now + CART_SECONDS),
      })) fail("CONTENTION");
      saved = await store.read(auth.cartId);
      fenceCartKey(auth, saved?.record, now);
    }
    const keptAttempt = currentAttempt(saved?.record.attempts, saved?.record.paymentWinner), live = cartLines(saved?.record, now), savedVer = saved?.version ?? null;
    let reviewToken: string | undefined, liveEstimateTotal: Money | null = null;
    if (keys !== "stop") {
      try {
        const quoted = live.length
          ? (writeQuote ?? await quoteCatalogBasket(runtime.catalog, live.map(catalogItemIdOf), { resolveProvider: runtime.host.resolveAvailabilityProvider }))
          : undefined;
        const ships = Boolean(quoted?.ok && quoted.lines.some(l => l.fulfillment === "physical"));
        const shipping = ships && runtime.pricing ? await runtime.pricing.resolveShippingConfiguration() : undefined;
        if (quoted?.ok && (!ships || !runtime.pricing || shipping)) {
          if (!keptAttempt || keptAttempt.phase !== "paid" && !keptAttempt.addons?.length && !keptAttempt.payment.pricing?.tax) {
            const sub = live.reduce((s, l, i) => s + parseMinorUnits(quoted.lines[i]!.unitPrice!.minor) * BigInt(l.quantity), 0n);
            const ship = ships && shipping?.mode === "flat" && (!shipping.freeOver || sub < parseMinorUnits(shipping.freeOver.minor)) ? parseMinorUnits(shipping.amount?.minor ?? "0") : 0n;
            liveEstimateTotal = normalizeMoney({ currency: "USD", minor: String(sub + ship) });
          }
          if (!keptAttempt || keptAttempt.phase === "released") reviewToken = await computeReviewedCartToken(savedVer, live, quoted.lines.map(q => q.unitPrice?.minor), shipping ?? undefined);
        }
        if (keptAttempt && keptAttempt.phase !== "released" && keptAttempt.phase !== "paid") reviewToken = keptAttempt.reviewToken ?? await activeAttemptReviewToken(savedVer, keptAttempt, runtime.pricing);
      } catch { /* best-effort review fingerprint; cart read stays available */ }
    }
    const ctx: ProjectCheckoutContext = { liveEstimateTotal, canSupersede: canSupersede(runtime.host.capabilities), cartHasLines: live.length > 0 };
    const checkout = keptAttempt ? projectGuestCheckout(keptAttempt, !keys ? nowSeconds(runtime) : now, ctx) : projectPreparedGuestCheckout(ctx);
    const kept = checkout.order && await runtime.paidOrders?.status?.(checkout.order.orderId).catch(() => null);
    if (kept) Object.assign(checkout.order!, kept);
    return { ok: true, capabilityId: auth.capabilityId, checkout, cart: { lines: live, ...saved?.record.attributes && { attributes: saved.record.attributes }, version: savedVer, expiresAt: +(saved?.record.cartExpires ?? now + CART_SECONDS) }, ...reviewToken && { reviewToken } };
  } catch (error) {
    return guestSafeResult(error);
  }
}

export function admitGuestCheckoutStatusInput(raw: unknown): { attemptId?: string } {
  const input = raw === undefined ? {} : asObject(raw), keys = sortedKeys(input);
  if (!keys) return {};
  if (keys !== "wake" && keys !== "attemptId" && keys !== "attemptId,wake" || keys.includes("wake") && input.wake !== true) fail("INVALID_CART");
  if (!keys.includes("attemptId")) return {};
  if (typeof input.attemptId !== "string" || !input.attemptId.trim() || input.attemptId.length > 256) fail("INVALID_CART");
  return { attemptId: input.attemptId.trim() };
}

function contactRequirements(runtime: GuestCheckoutRuntime): Promise<CheckoutContactRequirements> {
  if (!runtime.host.loadCheckoutContactRequirements) return Promise.reject(new CheckoutContactError("REQUIREMENTS_UNAVAILABLE"));
  return runtime.host.loadCheckoutContactRequirements().then(value => validateContactRequirements(value, false)).catch(error => {
    throw error instanceof CheckoutContactError ? error : new CheckoutContactError("REQUIREMENTS_UNAVAILABLE");
  });
}

const ERR_MATCH: readonly [string, GuestCheckoutErrorCode][] = [
  ["ALREADY_PAID", "ALREADY_PAID"], ["COUPON_WINDOW_TOO_SHORT", "COUPON_WINDOW_TOO_SHORT"],
  ["Reviewed cart mismatch", "REVIEWED_CART_MISMATCH"], ["Invalid cart", "INVALID_CART"], ["Invalid quantity", "INVALID_CART"],
  ["Zero-total", "INVALID_CART"], ["frozen", "CHECKOUT_FROZEN"], ["Retry requires", "RETRY_REQUIRED"],
  ["not found", "CHECKOUT_NOT_FOUND"], ["Product un", "PRODUCT_UNAVAILABLE"],
  ...!REGISTRY_BUILD ? [["Inventory", "INVENTORY_UNAVAILABLE"] as [string, GuestCheckoutErrorCode]] : [],
  ["Payment binding", "PAYMENTS_UNAVAILABLE"], ["contention", "CONTENTION"],
];
function guestSafeResult(error: unknown): GuestCheckoutResult {
  if (error instanceof GuestCheckoutError) return checkoutFailure(error.code, error.message, error.detail);
  if (error instanceof CheckoutContactError) return error.code === "REQUIREMENTS_UNAVAILABLE" ? guestCheckoutFailure("UNAVAILABLE") : checkoutFailure("INVALID_CART", error.message);
  const m = error instanceof Error ? error.message : "";
  return guestCheckoutFailure(ERR_MATCH.find(([s]) => m.includes(s))?.[1] ?? "UNAVAILABLE");
}

const paymentsReady = (host: GuestCheckoutHostOptions) => Boolean(host.paymentBindingRef?.trim() && host.resolvePayments);

export function executionOf(runtime: GuestCheckoutRuntime) {
  if (!paymentsReady(runtime.host)) fail("PAYMENTS_UNAVAILABLE");
  return {
    store: createCheckoutStore(runtime.carts), catalog: runtime.catalog,
    availability: { resolveProvider: runtime.host.resolveAvailabilityProvider },
    resolveInventory: !REGISTRY_BUILD && runtime.host.resolveInventory || (async () => null),
    paymentAssociations: runtime.paymentAssociations, paymentBindingRef: runtime.host.paymentBindingRef!.trim(),
    paymentMode: runtime.host.paymentMode, resolvePayments: runtime.host.resolvePayments!,
    createAttemptId: runtime.host.createAttemptId, now: runtime.host.now,
    loadCheckoutContactRequirements: runtime.host.loadCheckoutContactRequirements,
    pricing: runtime.pricing, paidOrders: runtime.paidOrders,
  };
}

const checkNewest = async (runtime: GuestCheckoutRuntime, cartId: string, stored: { version: string; record: CheckoutRecord }) =>
  currentAttempt([...stored.record.attempts, await reconcileCheckout(executionOf(runtime), cartId, stored.record.attempts.at(-1)!.attemptId, undefined, stored)], stored.record.paymentWinner)!;

const checkoutFailure = (code: GuestCheckoutError["code"], message: string, detail?: GuestCheckoutErrorDetail): GuestCheckoutResult =>
  ({ ok: false, error: { code, message, ...detail } });

export async function prepareGuestCheckout(runtime: GuestCheckoutRuntime, input?: unknown): Promise<GuestCheckoutResult> {
  try {
    admitGuestCheckoutPrepareInput(input);
    const requirements = await contactRequirements(runtime), minted = await mintGuestCapability(runtime);
    return { ok: true, capabilityId: minted.record.capabilityId, capability: minted.presentation,
      contactRequirements: { requirePhoneNumber: requirements.requirePhoneNumber }, checkout: projectPreparedGuestCheckout() };
  } catch (error) {
    return guestSafeResult(error);
  }
}

const projected = (capabilityId: string, attempt: CheckoutAttempt | undefined, now: number, ctx?: ProjectCheckoutContext): GuestCheckoutResult =>
  ({ ok: true, capabilityId, checkout: projectGuestCheckout(attempt, now, ctx) });

export async function startGuestCheckout(
  runtime: GuestCheckoutRuntime,
  input: unknown,
  headers?: Headers | Record<string, string>,
  door?: boolean,
): Promise<GuestCheckoutResult> {
  try {
    admitGuestCheckoutStartInput(input, door);
    const { news, reviewToken, expectedAttemptId: ea, expectedCartVersion: ev, idempotencyKey: ik, displayedTotal: dt, instrument, couponDeadlineAt, pinnedHolds, ...rest } = input as Record<string, unknown>;
    const { auth, store, now } = await openCart(runtime, headers);
    const ready = paymentsReady(runtime.host), recover = door && !sortedKeys(input as object);
    if (!ready && !recover) fail("PAYMENTS_UNAVAILABLE");
    const existing = await store.read(auth.cartId), previous = existing ? currentAttempt(existing.record.attempts, existing.record.paymentWinner) : undefined;
    const retryAfter = previous?.phase === "released" ? previous.attemptId : undefined, activePrev = retryAfter ? undefined : previous;
    const ctx: ProjectCheckoutContext = { canSupersede: canSupersede(runtime.host.capabilities), cartHasLines: cartLines(existing?.record, now).length > 0 };
    if (recover && activePrev) {
      fenceCartKey(auth, existing!.record, now);
      return projected(auth.capabilityId, ready ? await checkNewest(runtime, auth.cartId, existing!) : activePrev, now, ctx);
    }
    if (!ready) fail("PAYMENTS_UNAVAILABLE");
    if (ea !== undefined || ev !== undefined || ik !== undefined || dt !== undefined || door && runtime.host.capabilities?.boundForms) {
      fenceCartKey(auth, existing?.record, now);
      if (typeof ea === "string") {
        const { active, v } = requireBoundActive(existing, ea, ev, ik), aid = active.attemptId;
        if (!MINOR(dt) || dt !== active.payment.total.minor) conflict("ATTEMPT_MISMATCH", aid, v);
        if (active.phase === "reserving") conflict("PAYMENT_IN_FLIGHT", aid, v);
        if (isCancelling(active.phase)) conflict("CANCEL_IN_PROGRESS", aid, v);
        if (active.hold) conflict("PAYMENT_HELD", aid, v, earliestHoldVerificationAt(active, now));
        return projected(auth.capabilityId, await checkNewest(runtime, auth.cartId, existing!), now, ctx);
      }
      const v = existing?.version ?? null, activeId = activePrev?.attemptId ?? null, paid = paidOf(existing?.record);
      if (paid) conflict("ALREADY_PAID", paid.attemptId, v);
      if (ea !== null || ev !== v || !IDEM(ik) || activeId && activePrev!.startKey !== ik) conflict("ATTEMPT_MISMATCH", activeId, v);
      if (activeId) return projected(auth.capabilityId, await checkNewest(runtime, auth.cartId, existing!), now, ctx);
    }
    const lines = activePrev ? activePrev.cart : cartLines(existing?.record, now);
    if (!lines.length) fail("INVALID_CART");
    const extra: StartCheckoutExtra = {
      ...typeof ik === "string" && { startIdempotencyKey: ik }, ...instrument as CheckoutInstrument && { instrument: instrument as CheckoutInstrument },
      ...pinnedHolds as CheckoutPinnedHolds && { pinnedHolds: pinnedHolds as CheckoutPinnedHolds }, ...typeof couponDeadlineAt === "number" && { couponDeadlineAt },
    };
    const attempt = await startCheckout(executionOf(runtime), auth.cartId, { ...rest, lines }, retryAfter, true,
      { remindAt: String(now + 36_000), news: news as true | undefined }, record => fenceCartKey(auth, record, now), reviewToken as string | undefined, extra);
    return projected(auth.capabilityId, attempt, now, ctx);
  } catch (error) {
    return guestSafeResult(error);
  }
}

export async function cancelGuestCheckout(
  runtime: GuestCheckoutRuntime,
  input: unknown,
  headers?: Headers | Record<string, string>,
): Promise<GuestCheckoutResult> {
  try {
    const raw = asObject(input);
    if ("lines" in raw || "attributes" in raw || "addons" in raw || "contact" in raw) conflict("CHECKOUT_FROZEN", null, null);
    const { expectedAttemptId: ea, expectedCartVersion: ev, idempotencyKey: ik, op = "begin", ...extra } = raw;
    if (Object.keys(extra).length || op !== "begin" && op !== "recover" || !IDEM(ik)) fail("INVALID_CART");
    const { auth, store, now: rawNow } = await openCart(runtime, headers), now = Math.floor(rawNow), enabled = canSupersede(runtime.host.capabilities);
    for (let tries = 0; tries < 5; tries++) {
      const stored = await store.read(auth.cartId);
      fenceCartKey(auth, stored?.record, now);
      if (!enabled) conflict("CHECKOUT_FROZEN", currentAttempt(stored?.record.attempts, stored?.record.paymentWinner)?.attemptId ?? null, stored?.version ?? null);
      const { active, v } = requireBoundActive(stored, ea, ev, ik), aid = active.attemptId;
      const lv = stored!.record.attempts.findIndex(a => a.attemptId === aid) + 1, inC = isCancelling(active.phase);
      let next = active, nextVer = v;
      if (!(inC && op === "begin" && active.op?.key === ik)) {
        if (inC && op !== "recover") conflict("CANCEL_IN_PROGRESS", aid, v);
        const until = earliestHoldVerificationAt(active, now);
        if (!inC && (active.hold || until !== undefined && now < until)) conflict("PAYMENT_HELD", aid, v, until);
        next = { ...active, phase: inC ? active.phase : "cancelling", cancelReq: true,
          op: { key: inC && active.op?.key ? active.op.key : ik, generation: (active.op?.generation ?? 0) + 1, leaseAt: now } };
        const cas = await runtime.carts.compareAndSet(auth.cartId, v, { ...stored!.record, attempts: stored!.record.attempts.map(a => a.attemptId === aid ? next : a) });
        if (!cas.applied) continue;
        nextVer = cas.revision;
      }
      const lock = lockOf(next, lv);
      return {
        ok: true, capabilityId: auth.capabilityId,
        checkout: projectGuestCheckout(next, now, { canSupersede: true, cartHasLines: cartLines(stored?.record, now).length > 0 }),
        cancel: { orderId: "order:" + aid, attemptId: aid, lockVersion: lv, generation: next.op!.generation, idempotencyKey: next.op!.key, cartVersion: nextVer, phase: next.phase, pendingReleases: pendingExternalReleases(next) },
        ...lock && { lock },
      };
    }
    fail("CONTENTION");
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
    const admitted = admitGuestCheckoutStatusInput(input), { auth, store, now } = await openCart(runtime, headers), stored = await store.read(auth.cartId);
    fenceCartKey(auth, stored?.record, now);
    const ctx: ProjectCheckoutContext = { canSupersede: canSupersede(runtime.host.capabilities), cartHasLines: cartLines(stored?.record, now).length > 0 };
    if (!paymentsReady(runtime.host)) return projected(auth.capabilityId, currentAttempt(stored?.record.attempts ?? [], stored?.record.paymentWinner), now, ctx);
    if (!stored?.record.attempts.length && admitted.attemptId === undefined) return { ok: true, capabilityId: auth.capabilityId, checkout: projectPreparedGuestCheckout() };
    const current = currentAttempt(stored?.record.attempts ?? [], stored?.record.paymentWinner);
    if (!current) fail("CHECKOUT_NOT_FOUND");
    const hinted = admitted.attemptId ?? "";
    if (hinted && !stored?.record.attempts.some(attempt => attempt.attemptId === hinted)) fail("CHECKOUT_NOT_FOUND");
    const attempt = hinted ? await reconcileCheckout(executionOf(runtime), auth.cartId, hinted, undefined, stored) : await checkNewest(runtime, auth.cartId, stored!);
    return projected(auth.capabilityId, attempt, now, ctx);
  } catch (error) {
    return guestSafeResult(error);
  }
}

export const guestCheckoutFailure = (code: GuestCheckoutError["code"]): GuestCheckoutResult =>
  checkoutFailure(code, guestCheckoutErrorMessage(code));
