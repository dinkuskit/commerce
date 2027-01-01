import { wholeEpochSeconds } from "../../shared/clock.js";
import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import { catalogItemIdOf, isRecord, jsonBytes, sortedKeys } from "../../shared/record.js";
import { checkoutConflict as conflict, failGuestCheckout as fail, GuestCheckoutError, guestCheckoutErrorMessage } from "./errors.js";
import { activeAttemptReviewToken, cartInput, computeReviewedCartToken, currentAttempt, currentOf, paidOf, pendingExternalReleases, startCheckout, reconcileCheckout, REVIEW_TOKEN_PATTERN, UNIT_MINOR_PATTERN, type StartCheckoutExtra } from "./orchestrate.js";
import { quoteCatalogBasket } from "../storefront-availability/kernel/index.js";
import { normalizeMoney, parseMinorUnits, rememberReads, resolveCatalogVariantMember, variantSelections, type Money } from "../catalog/kernel/index.js";
import { authorizeGuestCapability, CART_SECONDS, fenceCartKey, mintGuestCapability, readGuestCapabilityHeader } from "./capability.js";
import { earliestHoldVerificationAt, projectGuestCheckout, projectPreparedGuestCheckout, type ProjectCheckoutContext } from "./project.js";
import { canSupersede, isInst, lockOf } from "./host-services.js";
import { createCheckoutStore } from "./storage.js";
import { sha256Hex } from "../../shared/secret.js";
import { CheckoutContactError, validateContactRequirements, type CheckoutContactRequirements } from "../checkout-contact/index.js";
import type {
  CartAttributes, CartLine, CheckoutAttempt, CheckoutPinnedHolds, CheckoutRecord,
  GuestCheckoutErrorCode, GuestCheckoutErrorDetail, GuestCheckoutHostOptions, GuestCheckoutResult, GuestCheckoutRuntime,
} from "./types.js";
import type { StorageCollection } from "emdash";

const IDEM = (v: unknown): v is string => typeof v === "string" && /^[!-~]{1,128}$/.test(v);
const MINOR = (v: unknown): v is string => typeof v === "string" && UNIT_MINOR_PATTERN.test(v);
const isPinned = (v: unknown): v is CheckoutPinnedHolds => isRecord(v) && Object.keys(v).every(k => (k === "couponRef" || k === "stockRef") && IDEM(v[k]));
const isCancelling = (p: CheckoutAttempt["phase"]) => p === "cancelling" || p === "releasing";

function asObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) fail("INVALID_CART");
  return value as Record<string, unknown>;
}

export function admitGuestCheckoutPrepareInput(raw: unknown): void {
  if (raw !== undefined && Object.keys(asObject(raw)).length) fail("INVALID_CART");
}

export function admitGuestCheckoutStartInput(raw: unknown, door?: boolean): void {
  parseStart(raw, door);
}

// Read each field once: start uses the very values that passed admission.
function parseStart(raw: unknown, door?: boolean) {
  const { news, reviewToken: rt, expectedAttemptId: ea, expectedCartVersion: ev, idempotencyKey: ik, displayedTotal: dt, instrument: inst, couponDeadlineAt: cd, pinnedHolds: ph, ...rest } = asObject(raw);
  const rk = sortedKeys(rest);
  if (news !== undefined && news !== true || rt !== undefined && (typeof rt !== "string" || !REVIEW_TOKEN_PATTERN.test(rt)) ||
    ea != null && !IDEM(ea) || ev != null && typeof ev !== "string" || ik !== undefined && !IDEM(ik) || dt !== undefined && !MINOR(dt) ||
    (inst !== undefined && (!door || !isInst(inst))) || (cd !== undefined && (!door || !Number.isFinite(cd))) ||
    (ph !== undefined && (!door || !isPinned(ph))) ||
    rk !== "" && rk !== "contact" && (!door || rk !== "addons" && rk !== "addons,contact")) fail("INVALID_CART");
  return { news, rt, ea, ev, ik, dt, inst, cd, ph, rest } as const;
}

export const stopKey = (email: string) => sha256Hex(email.trim().toLowerCase());

export function cartLines(record: CheckoutRecord | undefined, now: number): CartLine[] {
  return record?.cart && now < +record.cartExpires! && !record.paymentWinner && currentOf(record)?.phase !== "paid" ? record.cart.lines : [];
}

function cartAttributes(bag: unknown): CartAttributes {
  const entries = isRecord(bag) ? Object.entries(bag) : fail("INVALID_CART");
  if (entries.length > 10 || jsonBytes(bag) > 1000 ||
      !entries.every(([k, v]) => /^(?!dinkus_|_)[a-z0-9_.-]{1,40}$/.test(k) && typeof v === "string" && v.length < 256)) fail("INVALID_CART");
  return bag as CartAttributes;
}

async function cartLine(catalog: GuestCheckoutRuntime["catalog"]["catalog"], line: unknown): Promise<CartLine> {
  const keys = sortedKeys(asObject(line));
  if (keys === "catalogItemId,quantity") return line as CartLine;
  const { productId, options, quantity } = line as { productId: unknown; options: unknown; quantity: unknown };
  if (keys !== "options,productId,quantity" || typeof productId !== "string" || !isRecord(options)) fail("INVALID_CART");
  const product = (await resolveCatalogVariantMember(catalog, productId))?.product;
  const member = product?.members.find(m => m.selections.length === Object.keys(options).length &&
    variantSelections(product, m).every(s => options[s.optionLabel] === s.valueLabel));
  return member ? { catalogItemId: member.catalogItemId, quantity: quantity as number } : fail("PRODUCT_UNAVAILABLE");
}

// No injected availability provider or clock in the installed sandbox.
const availabilityOf = (runtime: GuestCheckoutRuntime) => REGISTRY_BUILD ? {} : { resolveProvider: runtime.host.resolveAvailabilityProvider };
const nowSeconds = (runtime: GuestCheckoutRuntime) => REGISTRY_BUILD ? wholeEpochSeconds() : runtime.host.now?.() ?? wholeEpochSeconds();
const run = (fn: () => Promise<GuestCheckoutResult>): Promise<GuestCheckoutResult> => Promise.resolve().then(fn).catch(guestSafeResult);
const projCtx = (runtime: GuestCheckoutRuntime, record: CheckoutRecord | undefined, now: number, liveEstimateTotal?: Money | null): ProjectCheckoutContext => ({
  ...liveEstimateTotal !== undefined && { liveEstimateTotal },
  canSupersede: canSupersede(runtime.host.capabilities),
  cartHasLines: cartLines(record, now).length > 0,
});

async function openCart(runtime: GuestCheckoutRuntime, headers?: Headers | Record<string, string>) {
  return { auth: await authorizeGuestCapability(runtime, readGuestCapabilityHeader(headers)), store: createCheckoutStore(runtime.carts), now: nowSeconds(runtime) };
}

/** Shared D12 conflict ladder for bound Continue and Cancel. Returns the matched active attempt. */
function requireBoundActive(
  stored: { version: string; record: CheckoutRecord } | null,
  ea: unknown, ev: unknown, ik: unknown,
): { active: CheckoutAttempt; v: string } {
  const v = stored?.version ?? null, paid = paidOf(stored?.record);
  if (paid) conflict("ALREADY_PAID", paid.attemptId, v);
  const active = currentOf(stored?.record), activeId = active && active.phase !== "released" ? active.attemptId : null;
  if (!activeId || ea !== activeId || ev !== v || !IDEM(ik)) conflict("ATTEMPT_MISMATCH", activeId, v);
  if (active!.inFlight) conflict("PAYMENT_IN_FLIGHT", activeId, v);
  return { active: active!, v: v! };
}

export function cartGuestCheckout(
  runtime: GuestCheckoutRuntime,
  input: unknown,
  headers?: Headers | Record<string, string>,
  stops?: Pick<StorageCollection<{ at: string }>, "put">,
): Promise<GuestCheckoutResult> {
  return run(async () => {
    const raw = input === undefined ? {} : asObject(input);
    if ("cancel" in raw && ("lines" in raw || "attributes" in raw)) conflict("CHECKOUT_FROZEN", null, null);
    const readOnly = raw.readOnly === true && sortedKeys(raw) === "readOnly";
    const keys = readOnly ? "" : sortedKeys(raw).replace(/^attributes,(?!s)/, "");
    if (!readOnly && (keys !== "" && keys !== "stop" && keys !== "lines,version" && keys !== "key,lines,version" || keys === "stop" && raw.stop !== true)) fail("INVALID_CART");
    const { auth, store, now } = await openCart(runtime, headers), stored = await store.read(auth.cartId), old = stored?.record;
    const fence = (r?: CheckoutRecord) => fenceCartKey(auth, r, now);
    fence(old);
    const { lines, version, key, attributes } = raw as { lines: unknown; version: unknown; key?: unknown; attributes?: unknown };
    const q = (c: typeof runtime.catalog, l: CartLine[]) => quoteCatalogBasket(c, l.map(catalogItemIdOf), availabilityOf(runtime));
    let writeQuote: Awaited<ReturnType<typeof quoteCatalogBasket>> | undefined, wroteLines: CartLine[] | undefined, saved = stored;
    const reread = async () => { saved = await store.read(auth.cartId); fence(saved?.record); };
    if (!keys) {
      const newest = !readOnly && paymentsReady(runtime.host) && old?.attempts.at(-1);
      if (newest) {
        await reconcileCheckout(executionOf(runtime), auth.cartId, newest.attemptId, undefined, stored);
        if (newest.phase !== "paid" && newest.phase !== "released") await reread();
      }
    } else if (keys === "stop") {
      await stops!.put(auth.emailHash ?? fail("CHECKOUT_NOT_FOUND"), { at: String(now) });
    } else if (key === undefined || key !== old?.cart?.key) {
      const paid = paidOf(old), attempt = currentOf(old), v = stored?.version ?? null;
      if (paid && runtime.host.capabilities?.boundForms) conflict("ALREADY_PAID", paid.attemptId, v);
      if (attempt && attempt.phase !== "released") conflict(attempt.inFlight ? "PAYMENT_IN_FLIGHT" : isCancelling(attempt.phase) ? "CANCEL_IN_PROGRESS" : "CHECKOUT_FROZEN", attempt.attemptId, v);
      if (!Array.isArray(lines) || lines.length > 100 || key !== undefined && (typeof key !== "string" || key.length > 128)) fail("INVALID_CART");
      const bag = attributes === undefined ? undefined : cartAttributes(attributes);
      if (version !== v) fail("CONTENTION");
      const reads = rememberReads({ catalog: runtime.catalog.catalog }), catalog = { ...runtime.catalog, ...reads.storage } as typeof runtime.catalog;
      await reads.prefetch("catalog", lines.flatMap(line => isRecord(line) && typeof line.productId === "string" ? [line.productId] : []));
      const merged = lines.length ? cartInput(await Promise.all(lines.map(line => cartLine(catalog.catalog, line)))) : [];
      const prev = cartLines(old, now);
      wroteLines = merged.filter(l => l.quantity > (prev.find(p => p.catalogItemId === l.catalogItemId)?.quantity ?? 0));
      writeQuote = await q(catalog, wroteLines);
      if (!writeQuote.ok) fail("PRODUCT_UNAVAILABLE");
      if (!await store.compareAndSet(auth.cartId, v, {
        ...old, attempts: old?.attempts ?? [], cart: { lines: merged, ...key && { key } }, ...bag && { attributes: bag }, cartExpires: String(now + CART_SECONDS),
      })) fail("CONTENTION");
      await reread();
    }
    const rec = saved?.record, keptAttempt = currentOf(rec), live = cartLines(rec, now), savedVer = saved?.version ?? null;
    let reviewToken: string | undefined, liveEstimateTotal: Money | null = null;
    if (keys !== "stop") {
      try {
        const quoted = live.length
          ? (wroteLines && JSON.stringify(live) === JSON.stringify(wroteLines) ? writeQuote! : await q(runtime.catalog, live))
          : undefined;
        if (quoted?.ok) {
          const ships = quoted.lines.some(l => l.fulfillment === "physical");
          const shipping = ships && runtime.pricing ? await runtime.pricing.resolveShippingConfiguration() : undefined;
          if (!ships || !runtime.pricing || shipping) {
            if (!keptAttempt || keptAttempt.phase !== "paid" && !keptAttempt.addons?.length && !keptAttempt.payment.pricing?.tax) {
              const sub = live.reduce((s, l, i) => s + parseMinorUnits(quoted.lines[i]!.unitPrice!.minor) * BigInt(l.quantity), 0n);
              const ship = shipping?.mode === "flat" && (!shipping.freeOver || sub < parseMinorUnits(shipping.freeOver.minor)) ? parseMinorUnits(shipping.amount?.minor ?? "0") : 0n;
              liveEstimateTotal = normalizeMoney({ currency: "USD", minor: String(sub + ship) });
            }
            if (!keptAttempt || keptAttempt.phase === "released") reviewToken = await computeReviewedCartToken(savedVer, live, quoted.lines.map(x => x.unitPrice?.minor), shipping ?? undefined);
          }
        }
        if (keptAttempt && keptAttempt.phase !== "released" && keptAttempt.phase !== "paid") reviewToken = keptAttempt.reviewToken ?? await activeAttemptReviewToken(savedVer, keptAttempt, runtime.pricing);
      } catch { /* best-effort review fingerprint; cart read stays available */ }
    }
    const ctx = projCtx(runtime, rec, now, liveEstimateTotal);
    const checkout = keptAttempt ? projectGuestCheckout(keptAttempt, !keys ? nowSeconds(runtime) : now, ctx) : projectPreparedGuestCheckout(ctx);
    if (checkout.order) Object.assign(checkout.order, await runtime.paidOrders?.status?.(checkout.order.orderId).catch(() => null));
    return { ok: true, capabilityId: auth.capabilityId, checkout, cart: { lines: live, ...rec?.attributes && { attributes: rec.attributes }, version: savedVer, expiresAt: +(rec?.cartExpires ?? now + CART_SECONDS) }, ...reviewToken && { reviewToken } };
  });
}

export function admitGuestCheckoutStatusInput(raw: unknown): { attemptId?: string } {
  const input = raw === undefined ? {} : asObject(raw), keys = sortedKeys(input), a = input.attemptId;
  if (!keys) return {};
  if (keys !== "wake" && keys !== "attemptId" && keys !== "attemptId,wake" || keys.includes("wake") && input.wake !== true) fail("INVALID_CART");
  if (!keys.includes("attemptId")) return {};
  const id = typeof a === "string" ? a.trim() : "";
  if (!id || (a as string).length > 256) fail("INVALID_CART");
  return { attemptId: id };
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
    availability: availabilityOf(runtime),
    resolveInventory: !REGISTRY_BUILD && runtime.host.resolveInventory || (async () => null),
    paymentAssociations: runtime.paymentAssociations, paymentBindingRef: runtime.host.paymentBindingRef!.trim(),
    paymentMode: runtime.host.paymentMode, resolvePayments: runtime.host.resolvePayments!,
    ...!REGISTRY_BUILD && { createAttemptId: runtime.host.createAttemptId, now: runtime.host.now },
    loadCheckoutContactRequirements: runtime.host.loadCheckoutContactRequirements,
    pricing: runtime.pricing, paidOrders: runtime.paidOrders,
  };
}

const checkNewest = async (runtime: GuestCheckoutRuntime, cartId: string, stored: { version: string; record: CheckoutRecord }) =>
  currentAttempt([...stored.record.attempts, await reconcileCheckout(executionOf(runtime), cartId, stored.record.attempts.at(-1)!.attemptId, undefined, stored)], stored.record.paymentWinner)!;

const checkoutFailure = (code: GuestCheckoutError["code"], message: string, detail?: GuestCheckoutErrorDetail): GuestCheckoutResult =>
  ({ ok: false, error: { code, message, ...detail } });

export function prepareGuestCheckout(runtime: GuestCheckoutRuntime, input?: unknown): Promise<GuestCheckoutResult> {
  return run(async () => {
    admitGuestCheckoutPrepareInput(input);
    const { requirePhoneNumber } = await contactRequirements(runtime), minted = await mintGuestCapability(runtime);
    return { ok: true, capabilityId: minted.record.capabilityId, capability: minted.presentation,
      contactRequirements: { requirePhoneNumber }, checkout: projectPreparedGuestCheckout() };
  });
}

const projected = (capabilityId: string, attempt: CheckoutAttempt | undefined, now: number, ctx?: ProjectCheckoutContext): GuestCheckoutResult =>
  ({ ok: true, capabilityId, checkout: projectGuestCheckout(attempt, now, ctx) });

export function startGuestCheckout(
  runtime: GuestCheckoutRuntime,
  input: unknown,
  headers?: Headers | Record<string, string>,
  door?: boolean,
): Promise<GuestCheckoutResult> {
  return run(async () => {
    const { news, rt, ea, ev, ik, dt, inst, cd, ph, rest } = parseStart(input, door);
    const { auth, store, now } = await openCart(runtime, headers);
    const ready = paymentsReady(runtime.host), recover = door && !sortedKeys(input as object);
    if (!ready && !recover) fail("PAYMENTS_UNAVAILABLE");
    const existing = await store.read(auth.cartId), previous = currentOf(existing?.record);
    const retryAfter = previous?.phase === "released" ? previous.attemptId : undefined, activePrev = retryAfter ? undefined : previous;
    const ctx = projCtx(runtime, existing?.record, now);
    const resume = async () => projected(auth.capabilityId, await checkNewest(runtime, auth.cartId, existing!), now, ctx);
    if (recover && activePrev) {
      fenceCartKey(auth, existing!.record, now);
      return ready ? resume() : projected(auth.capabilityId, activePrev, now, ctx);
    }
    if (!ready) fail("PAYMENTS_UNAVAILABLE");
    const bound = [ea, ev, ik, dt].some(x => x !== undefined) || Boolean(door && runtime.host.capabilities?.boundForms);
    if (bound) {
      fenceCartKey(auth, existing?.record, now);
      if (typeof ea === "string") {
        const { active, v } = requireBoundActive(existing, ea, ev, ik), aid = active.attemptId;
        if (!MINOR(dt) || dt !== active.payment.total.minor) conflict("ATTEMPT_MISMATCH", aid, v);
        if (active.phase === "reserving") conflict("PAYMENT_IN_FLIGHT", aid, v);
        if (isCancelling(active.phase)) conflict("CANCEL_IN_PROGRESS", aid, v);
        if (active.hold) conflict("PAYMENT_HELD", aid, v, earliestHoldVerificationAt(active, now));
        return resume();
      }
      const v = existing?.version ?? null, activeId = activePrev?.attemptId ?? null, paid = paidOf(existing?.record);
      if (paid) conflict("ALREADY_PAID", paid.attemptId, v);
      if (ea !== null || ev !== v || !IDEM(ik) || activeId && activePrev!.startKey !== ik) conflict("ATTEMPT_MISMATCH", activeId, v);
      if (activeId) return resume();
    }
    const lines = activePrev ? activePrev.cart : cartLines(existing?.record, now);
    if (!lines.length) fail("INVALID_CART");
    const extra: StartCheckoutExtra = {
      startIdempotencyKey: ik, boundStart: bound, expectedCartVersion: ev,
      instrument: inst, pinnedHolds: ph, couponDeadlineAt: cd as number | undefined,
    };
    const attempt = await startCheckout(executionOf(runtime), auth.cartId, { ...rest, lines }, retryAfter, true,
      { remindAt: String(now + 36_000), news }, record => fenceCartKey(auth, record, now), rt, extra);
    return projected(auth.capabilityId, attempt, now, ctx);
  });
}

export function cancelGuestCheckout(
  runtime: GuestCheckoutRuntime,
  input: unknown,
  headers?: Headers | Record<string, string>,
): Promise<GuestCheckoutResult> {
  return run(async () => {
    const raw = asObject(input);
    if ("lines" in raw || "attributes" in raw || "addons" in raw || "contact" in raw) conflict("CHECKOUT_FROZEN", null, null);
    const { expectedAttemptId: ea, expectedCartVersion: ev, idempotencyKey: ik, op = "begin", ...extra } = raw;
    if (Object.keys(extra).length || op !== "begin" && op !== "recover" || !IDEM(ik)) fail("INVALID_CART");
    const { auth, store, now: rawNow } = await openCart(runtime, headers), now = Math.floor(rawNow), enabled = canSupersede(runtime.host.capabilities);
    for (let tries = 0; tries < 5; tries++) {
      const stored = await store.read(auth.cartId);
      fenceCartKey(auth, stored?.record, now);
      if (!enabled) conflict("CHECKOUT_FROZEN", currentOf(stored?.record)?.attemptId ?? null, stored?.version ?? null);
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
        ...projected(auth.capabilityId, next, now, projCtx(runtime, stored?.record, now)),
        cancel: { orderId: "order:" + aid, attemptId: aid, lockVersion: lv, generation: next.op!.generation, idempotencyKey: next.op!.key, cartVersion: nextVer, phase: next.phase, pendingReleases: pendingExternalReleases(next) },
        ...lock && { lock },
      };
    }
    fail("CONTENTION");
  });
}

export function statusGuestCheckout(
  runtime: GuestCheckoutRuntime,
  input: unknown,
  headers?: Headers | Record<string, string>,
): Promise<GuestCheckoutResult> {
  return run(async () => {
    const { attemptId: hinted } = admitGuestCheckoutStatusInput(input), { auth, store, now } = await openCart(runtime, headers), stored = await store.read(auth.cartId);
    fenceCartKey(auth, stored?.record, now);
    const ctx = projCtx(runtime, stored?.record, now), current = currentOf(stored?.record);
    if (!paymentsReady(runtime.host)) return projected(auth.capabilityId, current, now, ctx);
    if (!stored?.record.attempts.length && !hinted) return { ok: true, capabilityId: auth.capabilityId, checkout: projectPreparedGuestCheckout() };
    if (!current || hinted && !stored?.record.attempts.some(a => a.attemptId === hinted)) fail("CHECKOUT_NOT_FOUND");
    return projected(auth.capabilityId, hinted ? await reconcileCheckout(executionOf(runtime), auth.cartId, hinted, undefined, stored) : await checkNewest(runtime, auth.cartId, stored!), now, ctx);
  });
}

export const guestCheckoutFailure = (code: GuestCheckoutError["code"]): GuestCheckoutResult =>
  checkoutFailure(code, guestCheckoutErrorMessage(code));
