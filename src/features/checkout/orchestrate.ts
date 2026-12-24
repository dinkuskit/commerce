import { epochSeconds, utcTimestamp } from "../../shared/clock.js";
import { catalogItemIdOf, fieldHasText, isRecord, sortedKeys } from "../../shared/record.js";
import { REGISTRY_BUILD } from "../../shared/registry-build.js";
import { sha256Hex } from "../../shared/secret.js";
import { normalizeMoney, parseMinorUnits, type Money } from "../catalog/kernel/index.js";
import { quoteCatalogBasket } from "../storefront-availability/kernel/index.js";
import { createCurrentPaymentRequest, providerSessionWindowIsValid } from "./payment-window.js";
import { composeCheckoutPricing, taxAddress } from "./pricing.js";
import { handOffPaidOrder, type PaidOrderHandoffResult } from "./paid-orders.js";
import { cut, lineOptions } from "../../shared/line-text.js";
import { CHECKOUT_PRICING_SCHEMA, CHECKOUT_VARIANT_SELECTION_SCHEMA } from "./types.js";
import type { AddonAnswer, AddonUse, CartLine, CheckoutAttempt, CheckoutExecution, CheckoutPaymentAssociation, CheckoutRecord, CheckoutLine, CheckoutVariantSelectionSnapshot, PaymentOutcome, PaymentSession, StockRequest, TrustedShippingConfiguration } from "./types.js";
import {
  captureCheckoutContact,
  CheckoutContactError,
  freezeCheckoutContactSnapshot,
} from "../checkout-contact/index.js";

export class CheckoutError extends Error {}
function fail(message: string): never { throw new CheckoutError(message); }

export const REVIEW_TOKEN_PATTERN = /^review:[0-9a-f]{64}:\d+$/u;
const UNIT_MINOR_PATTERN = /^(0|[1-9][0-9]{0,15})$/u;

export interface ReviewedCartLine {
  catalogItemId: string;
  quantity: number;
}

export type ReviewedCartShipping = Pick<TrustedShippingConfiguration, "mode" | "amount" | "freeOver"> & {
  configurationId?: string;
  revision?: number;
};

const moneyMinor = (money: Money | undefined) =>
  money?.currency === "USD" && typeof money.minor === "string" && UNIT_MINOR_PATTERN.test(money.minor) ? money.minor : "invalid";

function canonicalShipping(shipping: ReviewedCartShipping): string {
  const id = typeof shipping.configurationId === "string" && shipping.configurationId.trim() ? shipping.configurationId.trim() : null;
  const rev = typeof shipping.revision === "number" && Number.isSafeInteger(shipping.revision) ? shipping.revision : null;
  const amount = shipping.amount === undefined ? (shipping.mode === "free" ? "0" : null) : moneyMinor(shipping.amount);
  const freeOver = shipping.freeOver === undefined ? null : moneyMinor(shipping.freeOver);
  return JSON.stringify([id, rev, shipping.mode, amount, freeOver]);
}

export async function computeReviewedCartToken(
  version: string | number | null,
  lines: readonly ReviewedCartLine[],
  unitMinors: readonly (string | undefined)[],
  shipping?: ReviewedCartShipping | null,
): Promise<string> {
  const sorted = lines
    .map((line, index) => ({ line, unit: unitMinors[index] }))
    .sort((a, b) => (a.line.catalogItemId < b.line.catalogItemId ? -1 : a.line.catalogItemId > b.line.catalogItemId ? 1 : 0));
  let subtotal = 0n;
  let priced = true;
  const parts: string[] = [];
  for (const { line, unit: rawUnit } of sorted) {
    const unit = typeof rawUnit === "string" && UNIT_MINOR_PATTERN.test(rawUnit) ? rawUnit : "unpriced";
    if (unit === "unpriced") priced = false;
    else subtotal += BigInt(unit) * BigInt(line.quantity);
    parts.push(`${line.catalogItemId}:${line.quantity}:${unit}`);
  }
  const body = `${version ?? "null"}|USD|${parts.join("|")}|${priced ? subtotal.toString() : "unpriced"}`;
  const canonical = shipping ? `v3|${body}|ship:${canonicalShipping(shipping)}` : `v2|${body}`;
  return `review:${await sha256Hex(canonical)}:${lines.length}`;
}

/** Reviewed-cart token matching an active unpaid attempt's frozen terms at the current cart version. */
export async function activeAttemptReviewToken(
  version: string | number | null,
  attempt: CheckoutAttempt,
  pricing?: CheckoutExecution["pricing"],
): Promise<string> {
  const frozenShip = attempt.payment.pricing?.shipping;
  let shipping: ReviewedCartShipping | undefined;
  if (frozenShip && frozenShip.configurationId !== "not-shipped") {
    const currentShip = pricing ? await pricing.resolveShippingConfiguration() : null;
    shipping = currentShip &&
      currentShip.configurationId.trim() === frozenShip.configurationId &&
      currentShip.revision === frozenShip.revision &&
      (currentShip.mode === frozenShip.mode
        ? frozenShip.mode !== "flat" || frozenShip.charge.minor === currentShip.amount?.minor
        : frozenShip.mode === "free" && frozenShip.charge.minor === "0" && Boolean(currentShip.freeOver || attempt.addons?.length))
      ? currentShip
      : { configurationId: frozenShip.configurationId, revision: frozenShip.revision, mode: frozenShip.mode, ...(frozenShip.mode === "flat" ? { amount: frozenShip.charge } : {}) };
  }
  return computeReviewedCartToken(version, attempt.payment.lines, attempt.payment.lines.map(line => line.unitPrice.minor), shipping);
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
  const attemptId = (e.createAttemptId ?? (() => globalThis.crypto.randomUUID()))();
  if (!attemptId) fail("Invalid attempt identity");
  if (!e.paymentBindingRef.trim()) fail("Payment binding required");
  if (e.pricing && e.pricing.paymentPricingSchema !== CHECKOUT_PRICING_SCHEMA) {
    fail("Payments pricing schema unsupported");
  }
  const quote = await quoteCatalogBasket(e.catalog, cart.map(catalogItemIdOf), e.availability);
  if (!quote.ok) fail(QUOTE_FAILURES[quote.reason]!);
  const shipsGoods = quote.lines.some(line => line.fulfillment === "physical");
  let resolvedShipping: TrustedShippingConfiguration | undefined;
  let reviewedToken: string | undefined;
  if (reviewToken !== undefined) {
    if (shipsGoods && e.pricing) {
      const config = await e.pricing.resolveShippingConfiguration();
      if (!config) fail("Pricing configuration unavailable");
      resolvedShipping = structuredClone(config);
    }
    reviewedToken = await computeReviewedCartToken(
      cartVersion ?? null,
      cart,
      quote.lines.map(quoted => quoted.unitPrice?.minor),
      resolvedShipping,
    );
    if (reviewToken !== reviewedToken) fail("Reviewed cart mismatch");
  }
  const contactSnapshot = await captureCheckoutContact(rawContact, e.loadCheckoutContactRequirements, shipsGoods);
  for (const [index, quoted] of quote.lines.entries()) {
    const line = cart[index];
    const { variant } = quoted;
    if (variant) selections.push({ schema: CHECKOUT_VARIANT_SELECTION_SCHEMA, productId: variant.productId,
      catalogItemId: line.catalogItemId, selections: variant.selections, fulfillment: variant.fulfillment });
    // Payments shows the choices under the name on Stripe's page, the same text as the order page.
    const options = cut(lineOptions({ variantSelections: selections }, line.catalogItemId));
    lines.push({ ...line, name: quoted.name, unitPrice: quoted.unitPrice, ...(options ? { options } : {}) });
    // Catalog quotes stock only for a managed item, which the Registry build never has.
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
  if (!resolvedShipping && shipsGoods && e.pricing) {
    const config = await e.pricing.resolveShippingConfiguration();
    if (!config) fail("Pricing configuration unavailable");
    resolvedShipping = structuredClone(config);
  }
  const pricing = e.pricing ? await composeCheckoutPricing(lines, e, shipsGoods, addons, taxAddress(delivery ?? billing), resolvedShipping)
    : addons ? fail("Pricing composition is unavailable") : undefined;
  reviewedToken ??= await computeReviewedCartToken(
    cartVersion ?? null,
    cart,
    quote.lines.map(quoted => quoted.unitPrice?.minor),
    resolvedShipping,
  );
  const minor = lines.reduce((sum, line) => sum + parseMinorUnits(line.unitPrice.minor) * BigInt(line.quantity), 0n).toString();
  const total = pricing?.finalTotal ?? normalizeMoney({ currency: "USD", minor });
  return {
    attemptId,
    cart,
    contactSnapshot,
    reviewToken: reviewedToken,
    ...(e.paymentMode ? { paymentMode: e.paymentMode } : {}),
    ...(selections.length ? { variantSelections: selections } : {}),
    payment: createCurrentPaymentRequest({
    attemptId, bindingRef: e.paymentBindingRef, lines, total,
    ...(pricing ? { pricing } : {}),
    }),
    ...(stock ? { stock } : {}),
    ...(addons ? { addons: addons.map(({ from, ref, codes }) => ({ from, ref, codes })) } : {}),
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
  if (!list.length || list.length > 4 || new Set(list.map(answer => answer.from)).size < list.length ||
    !list.every(answer => /^(codes,)?from,lines(,ref)?(,ship)?(,shipRate,to)?$/.test(sortedKeys(answer)) && TEXT(answer.from, 64) &&
      (answer.ref === undefined || TEXT(answer.ref, 200)) && (answer.ship ?? "free") === "free" && (answer.to === undefined || RATE(answer.shipRate)) &&
      (answer.codes ?? []).length <= 6 && (answer.codes ?? []).every(code => TEXT(code, 64)) && answer.lines.length <= 100 &&
      answer.lines.every(line => sortedKeys(line) === (answer.to === undefined ? "item,off,price,qty" : "item,off,price,qty,rate") &&
        TEXT(line.item, 200) && CENTS(line.price) && CENTS(line.off) && (answer.to === undefined || RATE(line.rate)))) ||
    JSON.stringify(list.map(answer => [answer.from, answer.ref, answer.codes])).length > 1500) {
    fail("Invalid add-on answer");
  }
  return list;
}
const chosen = (addons?: readonly AddonUse[]) => JSON.stringify(addons?.map(({ from, codes }) => [from, codes]) ?? []);
/** Prefer the earliest paid attempt over later ones (a late payment can revive an earlier expired attempt). */
export const currentAttempt = (attempts?: readonly CheckoutAttempt[]) => attempts?.find(a => a.phase === "paid") ?? attempts?.at(-1);

type StoredCheckoutRead = { version: string; record: CheckoutRecord } | null;

/** cartId is a server-owned, tenant-scoped guest capability; never accept arbitrary browser IDs. */
/** `saved`: the lines were read from the saved cart, which must still hold them (the guest route). */
/** `remind`: the left cart's fields, saved with the new attempt unless that cart was already left (or emailed by a 0.9.0 beta). */
export async function startCheckout(e: CheckoutExecution, cartId: string, rawCart: unknown, retryAfter?: string, saved?: boolean,
  remind?: Pick<CheckoutRecord, "remindAt" | "news">, fence?: (record?: CheckoutRecord) => void, reviewToken?: string): Promise<CheckoutAttempt> {
  if (!cartId.trim()) fail("Invalid cart identity");
  const body = isRecord(rawCart) ? rawCart as { lines: unknown; contact?: unknown; addons?: AddonAnswer[] } : undefined;
  if (!Array.isArray(rawCart) && !body || body && !/^(addons,)?(contact,)?lines$/.test(sortedKeys(body))) fail("Invalid cart");
  const requested = body && "addons" in body ? addonAnswers(body.addons!) : undefined;
  const cart = cartInput(body ? body.lines : rawCart);
  for (let tries = 0; tries < 20; tries++) {
    const stored = await e.store.read(cartId);
    fence?.(stored?.record);
    const previous = currentAttempt(stored?.record.attempts);
    if (previous && previous.phase !== "released") {
      if (reviewToken !== undefined && previous.phase !== "paid" &&
        reviewToken !== previous.reviewToken &&
        reviewToken !== await activeAttemptReviewToken(stored!.version, previous, e.pricing)) {
        fail("Reviewed cart mismatch");
      }
      // Its cart and its add-ons' codes are both frozen.
      if (JSON.stringify(previous.cart) + chosen(previous.addons) !== JSON.stringify(cart) + chosen(requested)) fail("Active checkout cart is frozen");
      return drive(e, cartId, previous.attemptId, true, undefined, stored);
    }
    // Checkout buys the saved cart: one changed, or deleted by expiry cleanup, since it was read is contention.
    if ((saved || stored?.record.cart) && JSON.stringify(stored?.record.cart?.lines) !== JSON.stringify(cart)) fail("Checkout contention; retry");
    if (previous && retryAfter !== previous.attemptId) fail("Retry requires the released attempt identity");
    if (!previous && retryAfter !== undefined) fail("Retry checkout not found");
    const attempt = await freeze(
      cart,
      e,
      requested,
      body?.contact,
      stored?.version ?? null,
      reviewToken,
    );
    // The saved cart's attributes are frozen with the attempt (commerce-cart-attributes-order-paid-20261123).
    const attributes = stored?.record.attributes;
    if (attributes && Object.keys(attributes).length) attempt.attributes = attributes;
    if (stored?.record.attempts.some(a => a.attemptId === attempt.attemptId)) fail("Attempt identity reused");
    // Persist the attempt before claiming its association, so a lost append leaves no claim behind.
    if (!await e.store.compareAndSet(cartId, stored?.version ?? null, { ...stored?.record, ...!stored?.record.emailed && !stored?.record.leftKey && remind, attempts: [...(stored?.record.attempts ?? []), attempt] })) {
      continue;
    }
    if (e.paymentAssociations) {
      const association: CheckoutPaymentAssociation = {
        recordKind: "checkout-payment-association",
        attemptId: attempt.attemptId,
        cartId,
        bindingRef: attempt.payment.bindingRef,
      };
      const associationOwner = async (): Promise<"mine" | "foreign" | "none"> => {
        const port = e.paymentAssociations;
        if (!port || typeof port.get !== "function") return "none";
        const existing = await port.get(attempt.attemptId);
        return !existing ? "none" : sameAssociation(existing, association) ? "mine" : "foreign";
      };
      // Drop the append only after a foreign association proves no driver for this cart can claim it.
      const removeAppended = async (): Promise<boolean> => {
        for (let undo = 0; undo < 20; undo++) {
          const latest = await e.store.read(cartId);
          const mine = latest?.record.attempts.find(a => a.attemptId === attempt.attemptId);
          if (!latest || !mine) return true;
          if (mine.phase !== "reserving" || mine.session || mine.order) return false;
          const attempts = latest.record.attempts.filter(a => a.attemptId !== attempt.attemptId);
          if (!attempts.length && !latest.record.cart) {
            if (e.store.compareAndDelete) {
              if (await e.store.compareAndDelete(cartId, latest.version)) return true;
              continue;
            }
            if (await e.store.compareAndSet(cartId, latest.version, { ...latest.record, cart: { lines: cart }, attempts })) return true;
            continue;
          }
          if (await e.store.compareAndSet(cartId, latest.version, { ...latest.record, attempts })) return true;
        }
        return false;
      };
      let claimed: boolean;
      try {
        claimed = await e.paymentAssociations.claim(association);
      } catch (error) {
        // A thrown claim leaves ownership unknown. Keep the attempt: a resumed
        // start may already have claimed it and entered Inventory.reserve.
        throw error;
      }
      if (!claimed) {
        const owner = await associationOwner();
        if (owner === "mine") return drive(e, cartId, attempt.attemptId, true, undefined, undefined, REGISTRY_BUILD || !attempt.stock);
        // Without a foreign row, a resumed driver can still claim and reserve; keep the attempt.
        if (owner === "none" || !await removeAppended()) fail("Checkout contention; retry");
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
  e: CheckoutExecution,
  cartId: string,
  attemptId: string,
  settling?: SettlementProbe,
  initialRead?: StoredCheckoutRead,
): Promise<CheckoutAttempt> {
  return drive(e, cartId, attemptId, false, settling, initialRead);
}

function sameAssociation(existing: CheckoutPaymentAssociation, expected: CheckoutPaymentAssociation): boolean {
  return existing.recordKind === expected.recordKind &&
    existing.attemptId === expected.attemptId &&
    existing.cartId === expected.cartId &&
    existing.bindingRef === expected.bindingRef;
}

/** True when this driver may reserve stock or open a payment session. */
async function claimedForDrive(e: CheckoutExecution, cartId: string, attempt: CheckoutAttempt): Promise<boolean> {
  const port = e.paymentAssociations;
  if (!port) return true;
  const expected: CheckoutPaymentAssociation = {
    recordKind: "checkout-payment-association",
    attemptId: attempt.attemptId,
    cartId,
    bindingRef: attempt.payment.bindingRef,
  };
  if (typeof port.get === "function") {
    const existing = await port.get(attempt.attemptId);
    if (existing) return sameAssociation(existing, expected);
  }
  return port.claim(expected);
}

function samePaymentSession(left: PaymentSession, right: PaymentSession): boolean {
  return left.sessionId === right.sessionId && left.redirectUrl === right.redirectUrl &&
    left.createdAt === right.createdAt && left.expiresAt === right.expiresAt;
}

function validateOutcome(value: PaymentOutcome, attempt: CheckoutAttempt): void {
  if (value.outcome === "unknown") return;
  if (value.attemptId !== attempt.attemptId) fail("Payment identity mismatch");
  if (value.outcome === "not-created") {
    if (attempt.session) fail("Known payment session cannot be not-created");
    return;
  }
  const total = normalizeMoney(value.total);
  if (total.currency !== attempt.payment.total.currency || total.minor !== attempt.payment.total.minor) fail("Payment total mismatch");
  const s = value.session;
  if (!providerSessionWindowIsValid(s, attempt.payment)) fail("Invalid payment window");
  let url: URL;
  try { url = new URL(s.redirectUrl); } catch { return fail("Invalid payment redirect"); }
  if (url.protocol !== "https:" || url.username || url.password) fail("Invalid payment redirect");
  if (attempt.session && !samePaymentSession(attempt.session, s)) fail("Payment session changed");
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
  if (settling) settling.handoff = handoff;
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
export function release(next: CheckoutAttempt, reason: NonNullable<CheckoutAttempt["paymentReleaseReason"]>): void {
  next.phase = !REGISTRY_BUILD && next.stock ? "releasing" : "released";
  next.paymentReleaseReason = reason;
}
export function completeOrder(e: Pick<CheckoutExecution, "now">, next: CheckoutAttempt, attempt: CheckoutAttempt, attemptId: string, paymentId?: string): void {
  next.phase = "paid";
  next.order = {
    orderId: "order:" + attemptId, receiptId: "receipt:" + attemptId, attemptId,
    ...(paymentId === undefined ? {} : { paymentId }),
    ...(attempt.paymentMode ? { mode: attempt.paymentMode } : {}),
    paidAt: new Date((e.now?.() ?? epochSeconds()) * 1000).toISOString(),
    lines: attempt.payment.lines, total: attempt.payment.total,
    ...(attempt.payment.pricing ? { pricing: structuredClone(attempt.payment.pricing) } : {}),
    ...(attempt.variantSelections ? { variantSelections: structuredClone(attempt.variantSelections) } : {}),
    ...(attempt.ticketIds ? { ticketIds: [...attempt.ticketIds] } : {}),
    ...(next.contactSnapshot ? { contactSnapshot: next.contactSnapshot } : {}),
    ...(attempt.phase === "released" ? { paidAfterEnd: true as const } : {}),
    ...(attempt.addons ? { addons: attempt.addons } : {}),
    ...(attempt.attributes ? { attributes: attempt.attributes } : {}),
  };
}

async function drive(
  e: CheckoutExecution,
  cartId: string,
  attemptId: string,
  create: boolean,
  settling?: SettlementProbe,
  initialRead?: StoredCheckoutRead,
  alreadyClaimed = false,
): Promise<CheckoutAttempt> {
  let seeded = initialRead;
  for (let tries = 0; tries < 20; tries++) {
    const stored = seeded !== undefined ? seeded : await e.store.read(cartId);
    seeded = undefined;
    if (!stored) fail("Checkout not found");
    const index = stored.record.attempts.findIndex(a => a.attemptId === attemptId);
    const attempt = stored.record.attempts[index];
    if (!attempt) fail("Checkout not found");
    if (attempt.phase === "paid") return finishPaid(e, cartId, stored, attempt, settling);
    const isZero = attempt.payment.total.currency === "USD" && attempt.payment.total.minor === "0";
    const paidSibling = stored.record.attempts.find(a => (a.phase === "paid" || !!a.order) && a.attemptId !== attemptId);
    const supersededBy = create || isZero ? paidSibling : undefined;
    // Only a settling caller asks again about a checkout that ended unpaid (commerce-late-payment-makes-order-20261123).
    if (attempt.phase === "released" && !(settling && attempt.paymentReleaseReason === "expired-unpaid")) {
      return supersededBy ? finishPaid(e, cartId, stored, supersededBy, settling) : attempt;
    }
    const next = structuredClone(attempt);
    if (attempt.contactSnapshot) {
      next.contactSnapshot = freezeCheckoutContactSnapshot(attempt.contactSnapshot);
    }
    let paymentsFailed = false;
    const enteringPaying = attempt.phase === "reserving" && !paidSibling && (REGISTRY_BUILD || !attempt.stock);
    if (attempt.phase === "reserving" && !enteringPaying) {
      if (paidSibling) {
        release(next, "never-started");
      } else {
        // Claim before a hold, including a start that resumed this appended attempt.
        if (!await claimedForDrive(e, cartId, attempt)) continue;
        if (!REGISTRY_BUILD && attempt.stock) {
          const provider = await e.resolveInventory(attempt.stock.binding);
          if (!provider) return attempt;
          let result;
          try { result = await provider.reserve(structuredClone(attempt.stock)); } catch { return attempt; }
          const ticketIds = reserveTicketIds(result, attempt.stock.requirements.length);
          if (ticketIds === "unknown") return attempt;
          if (ticketIds === "rejected") {
            next.phase = "released";
            next.paymentReleaseReason = "never-started";
          } else {
            if (ticketIds) next.ticketIds = ticketIds;
            next.phase = "paying";
          }
        } else next.phase = "paying";
      }
    } else if (attempt.phase === "releasing") {
      if (!REGISTRY_BUILD && attempt.stock) {
        const provider = await e.resolveInventory(attempt.stock.binding);
        if (!provider) return attempt;
        let result;
        try { result = await provider.release(structuredClone(attempt.stock)); } catch { return attempt; }
        if (result !== "released") return attempt;
      }
      next.phase = "released";
    } else {
      // A sibling attempt already paid (a late payment can revive an earlier one):
      // never initiate another payment or complete a $0 retry; retain non-zero
      // paying retries until Payments authoritatively fences creation or confirms expiry.
      if (supersededBy) {
        if (!isZero) return finishPaid(e, cartId, stored, supersededBy, settling);
        release(next, "never-started");
      } else {
        if (enteringPaying) next.phase = "paying";
        // Resuming an appended attempt opens a payment session only after the same claim.
        if ((create || enteringPaying) && e.paymentAssociations && !alreadyClaimed) {
          if (!await claimedForDrive(e, cartId, attempt)) continue;
          if (!attempt.session && (await e.store.read(cartId))?.version !== stored.version) continue;
        }
        if (isZero) {
          completeOrder(e, next, attempt, attemptId);
        } else {
          let outcome: PaymentOutcome | undefined;
          // Current host support is not an authoritative provider creation fence.
          // Started in the other mode: wait until the store is back in it, so a test payment never becomes a live order or the reverse.
          if ((!attempt.payment.pricing || e.pricing?.paymentPricingSchema === CHECKOUT_PRICING_SCHEMA) &&
              (attempt.paymentMode ?? "test") === (e.paymentMode ?? "test")) {
            try {
              const payments = await e.resolvePayments(attempt.payment.bindingRef);
              if (payments && (!attempt.payment.pricing || payments.pricingSchema === CHECKOUT_PRICING_SCHEMA)) {
                outcome = await (create ? payments.ensureSession(structuredClone(attempt.payment)) : payments.lookup(structuredClone(attempt.payment)));
              }
            } catch { outcome = undefined; }
          }
          if (outcome) validateOutcome(outcome, attempt);
          if (outcome && attempt.phase === "released" && outcome.outcome !== "paid") return attempt;
          if (!outcome || outcome.outcome === "unknown") {
            if (!enteringPaying) return attempt;
            paymentsFailed = true;
          } else if (outcome.outcome === "not-created") {
            release(next, "not-created");
          } else {
            next.session = outcome.session;
            if (outcome.outcome === "paid") completeOrder(e, next, attempt, attemptId, outcome.paymentId);
            else if (outcome.outcome === "expired-unpaid") release(next, "expired-unpaid");
          }
        }
      }
    }
    // Confirming an unchanged attempt (the same open session) writes nothing,
    // so it does not consume the cart's version.
    const unchanged = next.phase === attempt.phase &&
      next.paymentReleaseReason === attempt.paymentReleaseReason &&
      ((next.session === undefined && attempt.session === undefined) ||
        (!!next.session && !!attempt.session && samePaymentSession(next.session, attempt.session))) &&
      JSON.stringify(next.order) === JSON.stringify(attempt.order) &&
      JSON.stringify(next.ticketIds) === JSON.stringify(attempt.ticketIds) &&
      JSON.stringify(next.contactSnapshot) === JSON.stringify(attempt.contactSnapshot);
    if (unchanged) {
      // Only skip the write while the read version is still current; a write
      // that landed meanwhile (a payment confirmation, say) is re-read above.
      const latest = await e.store.read(cartId);
      if (!latest || latest.version !== stored.version) continue;
      if (attempt.phase === "paying" && attempt.session &&
          (e.now ?? (() => Date.now() / 1000))() >= attempt.session.expiresAt) return { ...attempt, session: undefined };
      return attempt;
    }
    const attempts = [...stored.record.attempts];
    attempts[index] = next;
    // The order and the note that Orders has yet to hear of it are one write, as in financial.ts.
    const record: CheckoutRecord = { ...stored.record, attempts,
      ...next.order && e.paidOrders && { outboxKey: stored.record.outboxKey ?? `${utcTimestamp()} ${cartId}` } };
    if (await e.store.compareAndSet(cartId, stored.version, record)) {
      if (next.phase === "paying" && next.session) {
        // A local clock can suppress an old redirect but never authorize release.
        if ((e.now ?? epochSeconds)() >= next.session.expiresAt) return { ...next, session: undefined };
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
