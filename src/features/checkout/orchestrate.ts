import { epochSeconds, utcTimestamp } from "../../shared/clock.js";
import { catalogItemIdOf, fieldHasText, isRecord, sortedKeys } from "../../shared/record.js";
import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import { sha256Hex } from "../../shared/secret.js";
import { normalizeMoney, parseMinorUnits, type Money } from "../catalog/kernel/index.js";
import { quoteCatalogBasket } from "../storefront-availability/kernel/index.js";
import { checkoutConflict } from "./errors.js";
import { createCurrentPaymentRequest, providerSessionWindowIsValid } from "./payment-window.js";
import { composeCheckoutPricing, taxAddress } from "./pricing.js";
import { handOffPaidOrder, type PaidOrderHandoffResult } from "./paid-orders.js";
import { cut, lineOptions } from "../../shared/line-text.js";
import { CHECKOUT_PRICING_SCHEMA, CHECKOUT_VARIANT_SELECTION_SCHEMA, COUPON_MIN_REMAINING_SECONDS } from "./types.js";
import type { AddonAnswer, AddonUse, CartLine, CheckoutAttempt, CheckoutCouponLineageEntry, CheckoutExecution, CheckoutInstrument, CheckoutPaymentAssociation, CheckoutPaymentWinner, CheckoutPinnedHolds, CheckoutRecord, CheckoutLine, CheckoutVariantSelectionSnapshot, PaymentOutcome, PaymentSession, StockRequest, TrustedShippingConfiguration } from "./types.js";
import {
  captureCheckoutContact,
  CheckoutContactError,
  freezeCheckoutContactSnapshot,
} from "../checkout-contact/index.js";

// Installed checkout never supplies a clock or an ID generator.
const checkoutTime = (e: CheckoutExecution) => REGISTRY_BUILD ? epochSeconds() : (e.now ?? epochSeconds)();
export class CheckoutError extends Error {}
function fail(message: string): never { throw new CheckoutError(message); }

export const REVIEW_TOKEN_PATTERN = /^review:[0-9a-f]{64}:\d+$/u;
export const UNIT_MINOR_PATTERN = /^(0|[1-9][0-9]{0,15})$/u;

export interface ReviewedCartLine {
  catalogItemId: string;
  quantity: number;
}

export type ReviewedCartShipping = Pick<TrustedShippingConfiguration, "mode" | "amount" | "freeOver"> & {
  configurationId?: string;
  revision?: number;
};

const moneyMinor = (m?: Money) => m?.currency === "USD" && typeof m.minor === "string" && UNIT_MINOR_PATTERN.test(m.minor) ? m.minor : "invalid";

function canonicalShipping(s: ReviewedCartShipping): string {
  const id = typeof s.configurationId === "string" && s.configurationId.trim() || null;
  const rev = typeof s.revision === "number" && Number.isSafeInteger(s.revision) ? s.revision : null;
  return JSON.stringify([id, rev, s.mode, s.amount === undefined ? (s.mode === "free" ? "0" : null) : moneyMinor(s.amount), s.freeOver === undefined ? null : moneyMinor(s.freeOver)]);
}

export async function computeReviewedCartToken(
  version: string | number | null, lines: readonly ReviewedCartLine[], unitMinors: readonly (string | undefined)[], shipping?: ReviewedCartShipping | null,
): Promise<string> {
  const sorted = lines.map((line, i) => ({ line, unit: unitMinors[i] })).sort((a, b) => a.line.catalogItemId < b.line.catalogItemId ? -1 : a.line.catalogItemId > b.line.catalogItemId ? 1 : 0);
  let subtotal = 0n, priced = true;
  const parts = sorted.map(({ line, unit: r }) => {
    const unit = typeof r === "string" && UNIT_MINOR_PATTERN.test(r) ? r : "unpriced";
    if (unit === "unpriced") priced = false; else subtotal += BigInt(unit) * BigInt(line.quantity);
    return `${line.catalogItemId}:${line.quantity}:${unit}`;
  });
  const body = `${version ?? "null"}|USD|${parts.join("|")}|${priced ? subtotal : "unpriced"}`;
  return `review:${await sha256Hex(shipping ? `v3|${body}|ship:${canonicalShipping(shipping)}` : `v2|${body}`)}:${lines.length}`;
}

/** Reviewed-cart token matching an active unpaid attempt's frozen terms at the current cart version. */
export async function activeAttemptReviewToken(version: string | number | null, attempt: CheckoutAttempt, pricing?: CheckoutExecution["pricing"]): Promise<string> {
  const fs = attempt.payment.pricing?.shipping;
  let shipping: ReviewedCartShipping | undefined;
  if (fs && fs.configurationId !== "not-shipped") {
    const cs = pricing ? await pricing.resolveShippingConfiguration() : null;
    shipping = cs && cs.configurationId.trim() === fs.configurationId && cs.revision === fs.revision &&
      (cs.mode === fs.mode ? fs.mode !== "flat" || fs.charge.minor === cs.amount?.minor : fs.mode === "free" && fs.charge.minor === "0" && Boolean(cs.freeOver || attempt.addons?.length))
      ? cs : { configurationId: fs.configurationId, revision: fs.revision, mode: fs.mode, ...fs.mode === "flat" && { amount: fs.charge } };
  }
  return computeReviewedCartToken(version, attempt.payment.lines, attempt.payment.lines.map(l => l.unitPrice.minor), shipping);
}

const QUOTE_FAILURES = {
  unavailable: "Product unavailable",
  unpriced: "Product unpriced",
  // Catalog quotes these only for a managed item, which the Registry build never has.
  ...REGISTRY_BUILD ? {} : { "inventory-setup": "Inventory setup required", "inventory-unavailable": "Inventory unavailable" },
} as Record<string, string>;
export function cartInput(raw: unknown): CartLine[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) fail("Invalid cart");
  const quantities = new Map<string, number>();
  for (const line of raw) {
    if (!line || typeof line !== "object" || sortedKeys(line) !== "catalogItemId,quantity" ||
      !fieldHasText(() => line.catalogItemId) ||
      !Number.isSafeInteger(line.quantity) || line.quantity <= 0) fail("Invalid cart line");
    const id = line.catalogItemId.trim();
    const quantity = (quantities.get(id) ?? 0) + line.quantity;
    if (!Number.isSafeInteger(quantity)) fail("Invalid quantity");
    quantities.set(id, quantity);
  }
  return [...quantities].sort(([a], [b]) => a.localeCompare(b)).map(([catalogItemId, quantity]) => ({ catalogItemId, quantity }));
}
async function freeze(
  cart: CartLine[],
  e: CheckoutExecution,
  addons?: AddonAnswer[],
  rawContact?: unknown,
  cartVersion?: string | null,
  reviewToken?: string,
): Promise<CheckoutAttempt> {
  if (!e.loadCheckoutContactRequirements) throw new CheckoutContactError("REQUIREMENTS_UNAVAILABLE");
  const lines: CheckoutLine[] = [];
  const selections: CheckoutVariantSelectionSnapshot[] = [];
  let stock: StockRequest | undefined;
  const attemptId = REGISTRY_BUILD ? crypto.randomUUID() : (e.createAttemptId ?? (() => globalThis.crypto.randomUUID()))();
  if (!attemptId) fail("Invalid attempt identity");
  if (!e.paymentBindingRef.trim()) fail("Payment binding required");
  if (e.pricing && e.pricing.paymentPricingSchema !== CHECKOUT_PRICING_SCHEMA) {
    fail("Payments pricing schema unsupported");
  }
  const quote = await quoteCatalogBasket(e.catalog, cart.map(catalogItemIdOf), e.availability);
  if (!quote.ok) fail(QUOTE_FAILURES[quote.reason]!);
  const shipsGoods = quote.lines.some(line => line.fulfillment === "physical");
  let resolvedShipping: TrustedShippingConfiguration | undefined;
  if (shipsGoods && e.pricing) {
    const config = await e.pricing.resolveShippingConfiguration();
    if (!config) fail("Pricing configuration unavailable");
    resolvedShipping = structuredClone(config);
  }
  const reviewedToken = await computeReviewedCartToken(
    cartVersion ?? null, cart, quote.lines.map(q => q.unitPrice?.minor), resolvedShipping,
  );
  if (reviewToken !== undefined && reviewToken !== reviewedToken) fail("Reviewed cart mismatch");
  const contactSnapshot = await captureCheckoutContact(rawContact, e.loadCheckoutContactRequirements, shipsGoods);
  for (const [index, quoted] of quote.lines.entries()) {
    const line = cart[index];
    const { variant } = quoted;
    if (variant) selections.push({ schema: CHECKOUT_VARIANT_SELECTION_SCHEMA, productId: variant.productId,
      catalogItemId: line.catalogItemId, selections: variant.selections, fulfillment: variant.fulfillment });
    const options = cut(lineOptions({ variantSelections: selections }, line.catalogItemId));
    lines.push({ ...line, name: quoted.name, unitPrice: quoted.unitPrice, ...(options ? { options } : {}) });
    if (!REGISTRY_BUILD && quoted.stock) {
      stock ??= { operationId: attemptId, binding: quote.inventory!, requirements: [] };
      const existing = stock.requirements.find(r => r.skuId === quoted.stock!.skuId);
      if (existing) {
        existing.quantity += line.quantity;
        existing.allowBackorders &&= quoted.stock.allowBackorders;
        if (!Number.isSafeInteger(existing.quantity)) fail("Invalid quantity");
      } else stock.requirements.push({ skuId: quoted.stock.skuId, quantity: line.quantity, allowBackorders: quoted.stock.allowBackorders });
    }
  }
  const { delivery, billing } = contactSnapshot.contact;
  // The Registry host binds pricing with Payments; composeCheckoutPricing
  // itself fails closed if the binding is missing. Never take the unpriced path.
  const pricing = REGISTRY_BUILD || e.pricing ? await composeCheckoutPricing(lines, e, shipsGoods, addons, taxAddress(delivery ?? billing), resolvedShipping)
    : addons ? fail("Pricing composition is unavailable") : undefined;
  const total = REGISTRY_BUILD ? pricing!.finalTotal : pricing?.finalTotal ?? normalizeMoney({
    currency: "USD", minor: lines.reduce((sum, l) => sum + parseMinorUnits(l.unitPrice.minor) * BigInt(l.quantity), 0n).toString(),
  });
  return {
    attemptId, cart, contactSnapshot, reviewToken: reviewedToken,
    ...e.paymentMode && { paymentMode: e.paymentMode },
    ...selections.length && { variantSelections: selections },
    payment: createCurrentPaymentRequest({ attemptId, bindingRef: e.paymentBindingRef, lines, total, ...pricing && { pricing } }),
    ...stock && { stock }, ...addons && { addons: addons.map(({ from, ref, codes }) => ({ from, ref, codes })) },
    phase: "reserving",
  };
}



/** Printable ASCII only, so a character is a byte and the paid news stays under the courier's 8 KB. */
const TEXT = (value: unknown, max: number) => typeof value === "string" && /^[!-~]+$/.test(value) && value.length <= max;
const CENTS = (value: unknown) => typeof value === "string" && /^\d{1,10}$/.test(value) && +value <= 1e9;
/** A tax rate in millionths, under 100%. */
const RATE = (value: unknown) => typeof value === "string" && /^\d{1,6}$/.test(value);

/**
 * The add-ons' answers, as the store's own code hands them to the add-ons door (commerce-addons-door-20261124):
 * at most 4, one per add-on, each naming at most 100 lines and 6 codes; amounts are whole cents up to $10,000,000.
 * What the order keeps of them (each one's from, ref and codes) is at most 1,500 characters as JSON (punctuation counted), so the paid news fits the
 * courier's 8 KB beside the largest address. Anything malformed, including what makes a check throw, leaves checkout unavailable.
 */
function addonAnswers(list: AddonAnswer[]): AddonAnswer[] {
  if (!list.length || list.length > 4 || new Set(list.map(a => a.from)).size < list.length ||
    !list.every(a => {
      const tx = a.to !== undefined;
      return /^(codes,)?from,lines(,ref)?(,ship)?(,shipRate,to)?$/.test(sortedKeys(a)) && TEXT(a.from, 64) &&
        (a.ref === undefined || TEXT(a.ref, 200)) && (a.ship ?? "free") === "free" && (!tx || RATE(a.shipRate)) &&
        (a.codes ?? []).length <= 6 && (a.codes ?? []).every(c => TEXT(c, 64)) && a.lines.length <= 100 &&
        a.lines.every(l => sortedKeys(l) === (tx ? "item,off,price,qty,rate" : "item,off,price,qty") && TEXT(l.item, 200) && CENTS(l.price) && CENTS(l.off) && (!tx || RATE(l.rate)));
    }) ||
    JSON.stringify(list.map(a => [a.from, a.ref, a.codes])).length > 1500) fail("Invalid add-on answer");
  return list;
}
const chosen = (addons?: readonly AddonUse[]) => JSON.stringify(addons?.map(({ from, codes }) => [from, codes]) ?? []);
/** Prefer the immutable payment winner, then earliest paid attempt, else newest attempt. */
export const paidOf = (r?: CheckoutRecord) =>
  r && ((r.paymentWinner && r.attempts.find(a => a.attemptId === r.paymentWinner!.attemptId)) ?? r.attempts.find(a => a.phase === "paid" || !!a.order));
export const currentAttempt = (attempts?: readonly CheckoutAttempt[], winner?: CheckoutPaymentWinner) =>
  (winner && attempts?.find(a => a.attemptId === winner.attemptId)) ?? attempts?.find(a => a.phase === "paid") ?? attempts?.at(-1);
export const currentOf = (r?: CheckoutRecord) => currentAttempt(r?.attempts, r?.paymentWinner);

export interface StartCheckoutExtra {
  startIdempotencyKey?: string;
  boundStart?: boolean;
  expectedCartVersion?: string | null;
  instrument?: CheckoutInstrument;
  pinnedHolds?: CheckoutPinnedHolds;
  couponDeadlineAt?: number;
}

type StoredCheckoutRead = { version: string; record: CheckoutRecord } | null;

/** cartId is a server-owned, tenant-scoped guest capability; never accept arbitrary browser IDs. */
/** `saved`: the lines were read from the saved cart, which must still hold them (the guest route). */
/** `remind`: the left cart's fields, saved with the new attempt unless that cart was already left (or emailed by a 0.9.0 beta). */
export async function startCheckout(e: CheckoutExecution, cartId: string, rawCart: unknown, retryAfter?: string, saved?: boolean,
  remind?: Pick<CheckoutRecord, "remindAt" | "news">, fence?: (record?: CheckoutRecord) => void, reviewToken?: string, extra?: StartCheckoutExtra): Promise<CheckoutAttempt> {
  if (!cartId.trim()) fail("Invalid cart identity");
  const body = isRecord(rawCart) ? rawCart as { lines: unknown; contact?: unknown; addons?: AddonAnswer[] } : undefined;
  if (!Array.isArray(rawCart) && !body || body && !/^(addons,)?(contact,)?lines$/.test(sortedKeys(body))) fail("Invalid cart");
  const requested = body && "addons" in body ? addonAnswers(body.addons!) : undefined;
  const cart = cartInput(body ? body.lines : rawCart);
  for (let tries = 0; tries < 20; tries++) {
    const stored = await e.store.read(cartId);
    fence?.(stored?.record);
    const paid = paidOf(stored?.record), v = stored?.version ?? null;
    if (paid && extra?.boundStart) checkoutConflict("ALREADY_PAID", paid.attemptId, v);
    const previous = currentOf(stored?.record);
    if (previous && previous.phase !== "released") {
      if (extra?.boundStart && previous.startKey !== extra.startIdempotencyKey) checkoutConflict("ATTEMPT_MISMATCH", previous.attemptId, v);
      if (reviewToken !== undefined && previous.phase !== "paid" &&
        reviewToken !== previous.reviewToken &&
        reviewToken !== await activeAttemptReviewToken(stored!.version, previous, e.pricing)) {
        fail("Reviewed cart mismatch");
      }
      // Its cart and its add-ons' codes are both frozen.
      if (JSON.stringify(previous.cart) + chosen(previous.addons) !== JSON.stringify(cart) + chosen(requested)) fail("Active checkout cart is frozen");
      return drive(e, cartId, previous.attemptId, true, undefined, stored);
    }
    if (stored?.record.paymentWinner) fail("ALREADY_PAID");
    if (extra?.boundStart && v !== extra.expectedCartVersion) checkoutConflict("ATTEMPT_MISMATCH", null, v);
    // Checkout buys the saved cart: one changed, or deleted by expiry cleanup, since it was read is contention.
    if ((saved || stored?.record.cart) && JSON.stringify(stored?.record.cart?.lines) !== JSON.stringify(cart)) fail("Checkout contention; retry");
    if (previous && retryAfter !== previous.attemptId) fail("Retry requires the released attempt identity");
    if (!previous && retryAfter !== undefined) fail("Retry checkout not found");
    // D13: Non-sliding 60m coupon lineage window check before freeze/issuance.
    let nextLineage = stored?.record.couponLineage;
    if (extra?.couponDeadlineAt !== undefined) {
      const now = Math.floor(checkoutTime(e)), codes = requested?.flatMap(a => a.codes ?? []) ?? [];
      const updated: Record<string, CheckoutCouponLineageEntry> = { ...nextLineage };
      for (const code of codes.length ? codes : ["*"]) {
        const prior = updated[code]?.deadlineAt, eff = typeof prior === "number" && now < prior ? Math.min(prior, extra.couponDeadlineAt) : extra.couponDeadlineAt;
        if (!Number.isFinite(eff) || eff - now < COUPON_MIN_REMAINING_SECONDS) fail("COUPON_WINDOW_TOO_SHORT");
        updated[code] = { deadlineAt: eff };
      }
      nextLineage = updated;
    }
    const attempt = await freeze(cart, e, requested, body?.contact, stored?.version ?? null, reviewToken);
    Object.assign(attempt,
      extra?.startIdempotencyKey && { startKey: extra.startIdempotencyKey },
      extra?.instrument && { instrument: extra.instrument },
      extra?.pinnedHolds && (extra.pinnedHolds.couponRef || extra.pinnedHolds.stockRef) && { pinnedHolds: extra.pinnedHolds },
      stored?.record.attributes && Object.keys(stored.record.attributes).length && { attributes: stored.record.attributes },
    );
    if (stored?.record.attempts.some(a => a.attemptId === attempt.attemptId)) fail("Attempt identity reused");
    // Persist the attempt before claiming its association, so a lost append leaves no claim behind.
    if (!await e.store.compareAndSet(cartId, stored?.version ?? null, {
      ...stored?.record,
      ...nextLineage && { couponLineage: nextLineage },
      ...!stored?.record.emailed && !stored?.record.leftKey && remind,
      attempts: [...(stored?.record.attempts ?? []), attempt],
    })) {
      continue;
    }
    if (e.paymentAssociations) {
      const assoc = assocOf(attempt, cartId), port = e.paymentAssociations;
      if (!await port.claim(assoc)) {
        const existing = typeof port.get === "function" ? await port.get(attempt.attemptId) : null;
        if (existing && sameAssoc(existing, assoc)) return drive(e, cartId, attempt.attemptId, true, undefined, undefined, REGISTRY_BUILD || !attempt.stock);
        let removed = false;
        if (existing) for (let undo = 0; undo < 20 && !removed; undo++) {
          const latest = await e.store.read(cartId), mine = latest?.record.attempts.find(a => a.attemptId === attempt.attemptId);
          if (!latest || !mine) { removed = true; break; }
          if (mine.phase !== "reserving" || mine.session || mine.order) break;
          const attempts = latest.record.attempts.filter(a => a.attemptId !== attempt.attemptId);
          removed = !attempts.length && !latest.record.cart && e.store.compareAndDelete
            ? await e.store.compareAndDelete(cartId, latest.version)
            : await e.store.compareAndSet(cartId, latest.version, { ...latest.record, ...!attempts.length && !latest.record.cart && { cart: { lines: cart } }, attempts });
        }
        if (!removed) fail("Checkout contention; retry");
        continue;
      }
    }
    return drive(e, cartId, attempt.attemptId, true, undefined, undefined, REGISTRY_BUILD || !attempt.stock);
  }
  return fail("Checkout contention; retry");
}

/**
 * Passed only by a caller that settles payments: it asks again about a checkout that ended unpaid, since a late payment
 * still makes the order (commerce-late-payment-makes-order-20261123), and learns whether Orders took the paid order.
 */
export interface SettlementProbe { handoff: PaidOrderHandoffResult }

/** Identity only: the payments port answers for the payment; payloads and success pages are never authority. */
export async function reconcileCheckout(
  e: CheckoutExecution, cartId: string, attemptId: string, settling?: SettlementProbe, initialRead?: StoredCheckoutRead, instrument?: CheckoutInstrument,
): Promise<CheckoutAttempt> {
  return drive(e, cartId, attemptId, false, settling, initialRead, false, instrument);
}

function assocOf(attempt: CheckoutAttempt, cartId: string): CheckoutPaymentAssociation {
  return { recordKind: "checkout-payment-association", attemptId: attempt.attemptId, cartId, bindingRef: attempt.payment.bindingRef };
}
const sameAssoc = (a: CheckoutPaymentAssociation, b: CheckoutPaymentAssociation) =>
  a.recordKind === b.recordKind && a.attemptId === b.attemptId && a.cartId === b.cartId && a.bindingRef === b.bindingRef;

/** True when this driver may reserve stock or open a payment session. */
async function claimedForDrive(e: CheckoutExecution, cartId: string, attempt: CheckoutAttempt): Promise<boolean> {
  const port = e.paymentAssociations;
  if (!port) return true;
  const expected = assocOf(attempt, cartId);
  const existing = typeof port.get === "function" ? await port.get(attempt.attemptId) : null;
  return existing ? sameAssoc(existing, expected) : port.claim(expected);
}

function validateOutcome(value: PaymentOutcome, attempt: CheckoutAttempt): void {
  if (value.outcome === "unknown") return;
  if (value.attemptId !== attempt.attemptId) fail("Payment identity mismatch");
  if (value.outcome === "not-created") {
    if (attempt.session) fail("Known payment session cannot be not-created");
    return;
  }
  const s = value.session, a = attempt.session;
  const total = normalizeMoney(value.total);
  if (total.currency !== attempt.payment.total.currency || total.minor !== attempt.payment.total.minor) fail("Payment total mismatch");
  if (!providerSessionWindowIsValid(s, attempt.payment)) fail("Invalid payment window");
  let url: URL;
  try { url = new URL(s.redirectUrl); } catch { fail("Invalid payment redirect"); }
  if (url.protocol !== "https:" || url.username || url.password) fail("Invalid payment redirect");
  if (a && (a.sessionId !== s.sessionId || a.redirectUrl !== s.redirectUrl || a.createdAt !== s.createdAt || a.expiresAt !== s.expiresAt)) fail("Payment session changed");
  if (value.outcome === "paid" && !value.paymentId) fail("Missing payment identity");
}

/**
 * Hands Orders the paid order as this read of its cart holds it. A first copy carries everything the row says, so the row
 * then leaves the outbox, unless it changed meanwhile or holds another order. The background check sees to the rest.
 */
async function finishPaid(
  e: CheckoutExecution,
  cartId: string,
  { version, record }: NonNullable<StoredCheckoutRead>,
  attempt: CheckoutAttempt,
  settling?: SettlementProbe,
): Promise<CheckoutAttempt> {
  const handoff = await handOffPaidOrder(e, attempt, record.attempts);
  if (!REGISTRY_BUILD && settling) settling.handoff = handoff;
  const { outboxKey, ...rest } = record;
  if (outboxKey && e.paidOrders && handoff === "stored" && record.attempts.filter(({ order }) => order).length === 1) {
    await e.store.compareAndSet(cartId, version, rest).catch(() => {});
  }
  return attempt;
}

function reserveTicketIds(result: unknown, lines: number): readonly string[] | null | "rejected" | "unknown" {
  if (result === "unknown") return "unknown";
  if (result === "rejected") return "rejected";
  if (result === "reserved") return null;
  if (!isRecord(result)) fail("Invalid reservation outcome");
  const value = result as { outcome?: unknown; ticketIds?: unknown };
  if (value.outcome !== "reserved" || !Array.isArray(value.ticketIds)) fail("Invalid reservation outcome");
  const ids = value.ticketIds;
  if (ids.length !== lines || new Set(ids).size !== ids.length) fail("Invalid reservation outcome");
  for (const id of ids) if (typeof id !== "string" || !id.trim() || id !== id.trim()) fail("Invalid reservation outcome");
  return ids;
}
export const pendingExternalReleases = (a: CheckoutAttempt): ("coupon" | "stock")[] => [
  ...a.pinnedHolds?.couponRef && !a.released?.coupon ? ["coupon" as const] : [],
  ...a.pinnedHolds?.stockRef && !a.released?.stock ? ["stock" as const] : [],
];
export const endedRemind = (r: CheckoutRecord, next: CheckoutAttempt, wasReleased = false) =>
  next.phase === "released" && !wasReleased && typeof next.endedAt === "number" && !r.emailed && !r.leftKey &&
  !paidOf(r) && next.contactSnapshot?.contact.email
    ? { remindAt: String(next.endedAt + 36_000) } : {};
export function release(next: CheckoutAttempt, reason: NonNullable<CheckoutAttempt["paymentReleaseReason"]>, now?: number): void {
  const pending = (!REGISTRY_BUILD && Boolean(next.stock)) || pendingExternalReleases(next).length > 0;
  next.phase = pending ? "releasing" : "released";
  next.paymentReleaseReason = reason;
  if (!pending && typeof now === "number") next.endedAt = Math.floor(now);
}
export function completeOrder(e: Pick<CheckoutExecution, "now">, next: CheckoutAttempt, attempt: CheckoutAttempt, attemptId: string, paymentId?: string): void {
  next.phase = "paid";
  next.order = {
    orderId: "order:" + attemptId, receiptId: "receipt:" + attemptId, attemptId,
    ...paymentId !== undefined && { paymentId }, ...attempt.paymentMode && { mode: attempt.paymentMode },
    paidAt: new Date((REGISTRY_BUILD ? epochSeconds() : e.now?.() ?? epochSeconds()) * 1000).toISOString(),
    lines: attempt.payment.lines, total: attempt.payment.total,
    ...attempt.payment.pricing && { pricing: structuredClone(attempt.payment.pricing) },
    ...attempt.variantSelections && { variantSelections: structuredClone(attempt.variantSelections) },
    ...attempt.ticketIds && { ticketIds: [...attempt.ticketIds] },
    ...next.contactSnapshot && { contactSnapshot: next.contactSnapshot },
    ...attempt.phase === "released" && { paidAfterEnd: true as const },
    ...attempt.addons && { addons: attempt.addons }, ...attempt.attributes && { attributes: attempt.attributes },
  };
}

async function drive(
  e: CheckoutExecution, cartId: string, attemptId: string, create: boolean,
  settling?: SettlementProbe, initialRead?: StoredCheckoutRead, alreadyClaimed = false, instrument?: CheckoutInstrument,
): Promise<CheckoutAttempt> {
  let seeded = initialRead;
  const nowFn = () => checkoutTime(e);
  for (let tries = 0; tries < 20; tries++) {
    const stored = seeded !== undefined ? seeded : await e.store.read(cartId);
    seeded = undefined;
    if (!stored) fail("Checkout not found");
    const index = stored.record.attempts.findIndex(a => a.attemptId === attemptId), attempt = stored.record.attempts[index];
    if (!attempt) fail("Checkout not found");
    if (attempt.phase === "paid") return finishPaid(e, cartId, stored, attempt, settling);
    const isZero = attempt.payment.total.currency === "USD" && attempt.payment.total.minor === "0";
    const paid = paidOf(stored.record), paidSibling = paid && paid.attemptId !== attemptId ? paid : undefined;
    const supersededBy = create || isZero ? paidSibling : undefined;
    if (attempt.phase === "released" && !(!REGISTRY_BUILD && settling && attempt.paymentReleaseReason === "expired-unpaid")) {
      return supersededBy ? finishPaid(e, cartId, stored, supersededBy, settling) : attempt;
    }
    const next = structuredClone(attempt);
    if (attempt.contactSnapshot) next.contactSnapshot = freezeCheckoutContactSnapshot(attempt.contactSnapshot);
    let paymentsFailed = false;
    const enteringPaying = attempt.phase === "reserving" && !paidSibling && (REGISTRY_BUILD || !attempt.stock);
    if (attempt.phase === "reserving" && !enteringPaying) {
      if (paidSibling) release(next, "never-started", nowFn());
      else if (!REGISTRY_BUILD) {
        if (!await claimedForDrive(e, cartId, attempt)) continue;
        if (attempt.stock) {
          const provider = await e.resolveInventory(attempt.stock.binding);
          if (!provider) return attempt;
          let result;
          try { result = await provider.reserve(structuredClone(attempt.stock)); } catch { return attempt; }
          const ticketIds = reserveTicketIds(result, attempt.stock.requirements.length);
          if (ticketIds === "unknown") return attempt;
          if (ticketIds === "rejected") {
            next.phase = "released"; next.paymentReleaseReason = "never-started"; next.endedAt = Math.floor(nowFn());
          } else {
            if (ticketIds) next.ticketIds = ticketIds;
            next.phase = "paying";
          }
        } else next.phase = "paying";
      }
    } else if (attempt.phase === "releasing") {
      if (pendingExternalReleases(attempt).length > 0) return attempt;
      if (!REGISTRY_BUILD && attempt.stock) {
        const provider = await e.resolveInventory(attempt.stock.binding);
        if (!provider) return attempt;
        let result;
        try { result = await provider.release(structuredClone(attempt.stock)); } catch { return attempt; }
        if (result !== "released") return attempt;
      }
      next.phase = "released"; next.endedAt = Math.floor(nowFn());
    } else if (supersededBy) {
      if (!isZero) return finishPaid(e, cartId, stored, supersededBy, settling);
      release(next, "never-started", nowFn());
    } else {
      if (enteringPaying) next.phase = "paying";
      if ((create || enteringPaying) && e.paymentAssociations && !alreadyClaimed) {
        if (!await claimedForDrive(e, cartId, attempt)) continue;
        if (!attempt.session && (await e.store.read(cartId))?.version !== stored.version) continue;
      }
      if (isZero) completeOrder(e, next, attempt, attemptId);
      else {
        let outcome: PaymentOutcome | undefined;
        if ((!attempt.payment.pricing || e.pricing?.paymentPricingSchema === CHECKOUT_PRICING_SCHEMA) &&
            (attempt.paymentMode ?? "test") === (e.paymentMode ?? "test")) {
          try {
            const payments = await e.resolvePayments(attempt.payment.bindingRef);
            if (payments && (!attempt.payment.pricing || payments.pricingSchema === CHECKOUT_PRICING_SCHEMA)) {
              outcome = await (create && attempt.phase !== "cancelling" ? payments.ensureSession(structuredClone(attempt.payment)) : payments.lookup(structuredClone(attempt.payment)));
            }
          } catch { outcome = undefined; }
        }
        if (outcome) validateOutcome(outcome, attempt);
        if (outcome && attempt.phase === "released" && outcome.outcome !== "paid") return attempt;
        if (!outcome || outcome.outcome === "unknown") {
          if (!enteringPaying) return attempt;
          paymentsFailed = true;
        } else if (outcome.outcome === "not-created") {
          next.fenced = true; release(next, attempt.cancelReq ? "cancelled-unpaid" : "not-created", nowFn());
        } else {
          next.session = outcome.session;
          if (instrument && outcome.outcome === "open" && !attempt.session) next.instrument = instrument;
          if (outcome.outcome === "paid") completeOrder(e, next, attempt, attemptId, outcome.paymentId);
          else if (outcome.outcome === "expired-unpaid") {
            next.fenced = true; release(next, attempt.cancelReq ? "cancelled-unpaid" : "expired-unpaid", nowFn());
          }
        }
      }
    }
    const snap = (a: CheckoutAttempt) => JSON.stringify([a.phase, a.paymentReleaseReason, a.fenced, a.instrument, a.session, a.order, !REGISTRY_BUILD && a.ticketIds, a.contactSnapshot]);
    if (snap(next) === snap(attempt)) {
      // Only skip the write while the read version is still current; a write
      // that landed meanwhile (a payment confirmation, say) is re-read above.
      const latest = await e.store.read(cartId);
      if (!latest || latest.version !== stored.version) continue;
      if (attempt.phase === "paying" && attempt.session && nowFn() >= attempt.session.expiresAt) return { ...attempt, session: undefined };
      return attempt;
    }
    const attempts = [...stored.record.attempts];
    attempts[index] = next;
    // The order and the note that Orders has yet to hear of it are one write, as in financial.ts.
    const endedNow = endedRemind(stored.record, next, attempt.phase === "released");
    const record: CheckoutRecord = { ...stored.record, ...endedNow, attempts,
      ...next.order && e.paidOrders && { outboxKey: stored.record.outboxKey ?? `${utcTimestamp()} ${cartId}` } };
    if (await e.store.compareAndSet(cartId, stored.version, record)) {
      if (next.phase === "paying" && next.session) {
        // A local clock can suppress an old redirect but never authorize release.
        if (nowFn() >= next.session.expiresAt) return { ...next, session: undefined };
        return next;
      }
      if (paymentsFailed) return next;
      if (next.phase === "paid") {
        // The order is recorded, so a failed read changes nothing for the shopper.
        const saved = e.paidOrders && await e.store.read(cartId).catch(() => null) || { version: stored.version, record };
        return finishPaid(e, cartId, saved, saved.record.attempts.find(a => a.attemptId === attemptId) ?? next, settling);
      }
      if (next.phase === "released") return supersededBy ? finishPaid(e, cartId, stored, supersededBy, settling) : next;
    }
  }
  return fail("Checkout contention; retry");
}
