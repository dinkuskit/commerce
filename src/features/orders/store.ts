import type { StorageCollection } from "emdash";
import { utcTimestamp } from "../../shared/clock.js";
import { scanAll } from "../../shared/scan.js";
import { canonical, isRecord } from "../../shared/record.js";
import { isCheckoutContactSnapshot, isValidUsPostalCode, normalizeCheckoutDelivery, type CheckoutDeliveryAddress } from "../checkout-contact/index.js";
import { normalizeMoney } from "../catalog/kernel/index.js";
import { PAID_ORDER_SCHEMA, type OrderFinance, type PaidOrder, type PaidOrderReceiver } from "../../handoffs/paid-order.js";

export const ORDERS_COLLECTION = "orders";
export const ORDER_NUMBERS_COLLECTION = "order_numbers";
export const FIRST_ORDER_NUMBER = 1001;
export const MAX_TRACKING_UPDATES = 5;
const TRACKING_SETTLED_MS = 60_000;

export interface TrackingPair {
  carrier: string;
  tracking: string;
}

const nfkc = (v: string | null | undefined) => str(v) ? v.normalize("NFKC") : "";
export const normalizeCarrier = (value: string | null | undefined): string => nfkc(value).trim().replace(/\s+/g, " ").toLowerCase();
export const normalizeTracking = (value: string | null | undefined): string => nfkc(value).replace(/\s+/g, "").toUpperCase();

export const normalizeTrackingPair = (carrier?: string | null, tracking?: string | null): TrackingPair =>
  ({ carrier: normalizeCarrier(carrier), tracking: normalizeTracking(tracking) });

export function isMaterialTrackingChange(
  carrier: string | null | undefined,
  tracking: string | null | undefined,
  notified: TrackingPair | null | undefined,
  notifiedConfirmed?: boolean,
): boolean {
  const next = normalizeTrackingPair(carrier, tracking);
  return next.tracking !== "" && (notifiedConfirmed === false || !notified || next.carrier !== notified.carrier || next.tracking !== notified.tracking);
}

/** Lazy backfill for pre-upgrade completed orders on first new-code write (zero retroactive minting). */
export function backfillNotified(record: OrderRecord): OrderRecord {
  if (!record.completed || record.notified !== undefined) return record;
  return {
    ...record,
    notified: normalizeTrackingPair(record.completed.carrier, record.completed.tracking),
    notifiedConfirmed: true,
    trackSeq: record.trackSeq ?? 0,
  };
}

/** Orders' own record. Later order facts sit beside the copy, never inside it. */
export interface OrderRecord {
  paidOrder: PaidOrder;
  /** Case-folded checkout email (`""` when absent) so the order lookup reads by index. */
  emailKey?: string;
  /** Short number for people; absent until numbered. */
  number?: number;
  /** Starts at 1 (absent means 1) and goes up by one on every owner change. */
  revision?: number;
  /** The owner's corrected delivery address. Checkout's frozen copy never changes. */
  delivery?: CheckoutDeliveryAddress;
  /** Present once the order is Completed (shipped, never "delivered"); absent means Processing. */
  completed?: OrderCompletion;
  /** `<completed.at> <orderId>` while Completed, set by this version on: the indexed order of the courier's `order.shipped` news. */
  shippedKey?: string;
  /** `<completed.at> <orderId>` when a material re-completion tracking update should be announced via `order.tracking_updated`. */
  trackKey?: string;
  /** Monotonic count of minted tracking-update sequences (0..5); never decreases on reopen. */
  trackSeq?: number;
  /** Normalized carrier/tracking pair last announced to the customer (`undefined` before first completion). */
  notified?: TrackingPair | null;
  /** Set `false` when reopen withdraws an unconfirmed `trackKey`, forcing the next non-empty completion to mint. */
  notifiedConfirmed?: boolean;
  /** Set once the initial completion has settled so a later opt-out completion reopened within 60s never resets `notified`. */
  settledOnce?: boolean;
  /** What Checkout last said of the order's money. Absent until a payment operation is recorded through the host seam. */
  finance?: OrderFinance;
  /** `<time> <orderId>`, moved each time more money goes back: the indexed order of the courier's `order.refunded` news. */
  refundedKey?: string;
  /** `<stored at> <orderId>`, set when this version on stores the paid order: the indexed order of the courier's `order.paid` news. */
  paidKey?: string;
  /**
   * `<time> <orderId>` while Ship has not taken this version, `""` otherwise: the indexed list `fulfillment` reads.
   * Absent on orders kept by an older release until `fulfillment` marks them.
   */
  shipKey?: string;
  /** Written by older releases: the version Ship last took, or refused for good. */
  shipVersion?: number;
  /** Left by the retired isolated Ship TEST profile (0.3.0-beta.0 to beta.2): such an order never goes to Ship. */
  shipPin?: unknown;
}

export interface OrderCompletion {
  at: string;
  carrier?: string;
  tracking?: string;
}

export type OrdersCollection = Pick<StorageCollection<OrderRecord>, "get" | "getVersioned" | "compareAndSet" | "query" | "count">;
export type OrderNumbers = Pick<StorageCollection<{ next: number }>, "getVersioned" | "compareAndSet">;

const text = (v: unknown): v is string => str(v) && !!v && v.length <= 1024;
const money = (v: unknown) => { try { normalizeMoney(v); return true; } catch { return false; } };
const optional = (v: unknown, check: (v: unknown) => boolean) => v === undefined || check(v);
const optAll = (list: unknown[], check: (v: unknown) => boolean) => list.every(v => optional(v, check));
const listOf = (v: unknown, check: (v: unknown) => boolean) => Array.isArray(v) && v.every(check);
const line = (v: unknown) => isRecord(v) && text(v.catalogItemId) && text(v.name) && Number.isSafeInteger(v.quantity) && (v.quantity as number) > 0 && money(v.unitPrice);
const pricing = (v: unknown) => isRecord(v) && isRecord(v.shipping) && [v.merchandiseSubtotal, v.couponDiscount, v.netMerchandise, v.finalTotal, v.shipping.charge].every(money);
/**
 * Everything Orders shows or packs from must be well formed before a copy is kept for good.
 * A copy already kept before the contact check keeps any object there; the detail shows "No address".
 */
function admit(order: PaidOrder, kept = false): PaidOrder {
  const o = order as unknown;
  if (!isRecord(o) || o.schema !== PAID_ORDER_SCHEMA || ![o.orderId, o.receiptId, o.attemptId].every(text) ||
      !listOf(o.lines, line) || !(o.lines as unknown[]).length || !money(o.total) ||
      !optAll([o.paymentId, o.paidAt], text) || !optional(o.mode, m => m === "test" || m === "live") || !optional(o.ticketIds, v => listOf(v, text)) ||
      !optional(o.attributes, isRecord) || !optional(o.pricing, pricing) || !optional(o.variantSelections, v => listOf(v, isRecord)) ||
      !optional(o.contactSnapshot, kept ? isRecord : isCheckoutContactSnapshot)) throw new Error("Invalid paid order");
  return order;
}
const same = (kept: OrderRecord | null, order: PaidOrder) => kept && canonical(kept.paidOrder) === canonical(order) ? "duplicate" : "conflict";
const emailKeyOf = (order: PaidOrder) => { const raw = orderContact(order)?.email; return str(raw) ? raw.trim().toLowerCase() : ""; };

/** Orders' receiving side of the Checkout to Orders handoff. The first copy is kept for good. */
export function createPaidOrderReceiver(collection: Pick<OrdersCollection, "get" | "getVersioned" | "compareAndSet">, numbers?: OrderNumbers): PaidOrderReceiver {
  return {
    async receive(order, finance) {
      admit(order);
      const kept = await collection.get(order.orderId);
      if (kept) return same(kept, order);
      const number = numbers ? { number: await takeOrderNumber(numbers) } : {};
      const at = utcTimestamp(), first: OrderRecord = { paidOrder: structuredClone(order), emailKey: emailKeyOf(order), ...number, paidKey: `${at} ${order.orderId}` };
      const record = finance ? withFinance(first, finance, at) : first;
      return (await collection.compareAndSet(order.orderId, null, { ...record, revision: 1, shipKey: shipKeyOf(record, at) })).applied ? "stored" : same(await collection.get(order.orderId), order);
    },
    async finance(orderId, finance) {
      for (let tries = 0; tries < 5; tries++) {
        const kept = await collection.getVersioned(orderId);
        if ((kept?.value.finance?.seq ?? 0) >= finance.seq) return;
        if (kept && (await collection.compareAndSet(orderId, kept.revision, withFinance(kept.value, finance, utcTimestamp()))).applied) return;
      }
      throw new Error("Order busy");
    },
    async status(orderId) {
      const kept = await collection.get(orderId);
      return kept && { status: kept.completed ? "completed" : "processing", completed: kept.completed ?? null, number: kept.number ?? null, test: kept.paidOrder?.mode !== "live" };
    },
  };
}

/** The next short order number; a failed take throws and the caller retries later. */
export async function takeOrderNumber(numbers: OrderNumbers): Promise<number> {
  for (let tries = 0; tries < 8; tries++) {
    const kept = await numbers.getVersioned("next");
    const next = kept ? kept.value.next : FIRST_ORDER_NUMBER;
    if (!Number.isSafeInteger(next) || next < FIRST_ORDER_NUMBER) throw new Error("Invalid order number");
    if ((await numbers.compareAndSet("next", kept?.revision ?? null, { next: next + 1 })).applied) return next;
  }
  throw new Error("Order numbers busy");
}

/** Numbers kept orders that have none, oldest paid first. Returns how many were numbered. */
export async function numberOrders(collection: Pick<OrdersCollection, "getVersioned" | "compareAndSet">, numbers: OrderNumbers, kept: readonly OrderRecord[]): Promise<number> {
  let numbered = 0;
  const key = (r: OrderRecord) => (r.paidOrder.paidAt ?? "") + "\n" + r.paidOrder.orderId;
  for (const record of kept.filter(r => r.number === undefined).sort((a, b) => key(a) < key(b) ? -1 : 1)) {
    const current = await collection.getVersioned(record.paidOrder.orderId);
    if (!current || current.value.number !== undefined) continue;
    const base = backfillNotified(current.value);
    const update = { ...base, emailKey: emailKeyOf(base.paidOrder), number: await takeOrderNumber(numbers) };
    if ((await collection.compareAndSet(record.paidOrder.orderId, current.revision, update)).applied) numbered++;
  }
  return numbered;
}

export type OwnerChange = "saved" | "outdated" | "invalid" | "stopped";

/** Not shipped yet, and its money went back in full or is disputed: Ship is not offered it. One already shipped still reaches Ship, or Ship would label it again. */
export const stopped = ({ completed, finance }: OrderRecord, reopen = false) => (reopen || !completed) && /^(refunded|voided|dispute)/.test(finance?.state ?? "");

/** The order with the newest word on its money: news when more went back and not when none did after all, out of Ship's line while stopped, and in it again after. */
function withFinance(record: OrderRecord, finance: OrderFinance, at: string): OrderRecord {
  const base = backfillNotified(record);
  const next: OrderRecord = { ...base, finance, refundedKey: finance.refunded > (base.finance?.refunded ?? 0) ? `${at} ${base.paidOrder.orderId}` : finance.refunded ? base.refundedKey : undefined };
  const was = stopped(base), now = stopped(next);
  return was || now ? { ...next, shipKey: shipKeyOf(next, at), ...was !== now && { revision: (base.revision ?? 1) + 1 } } : next;
}

/** The order's place in line for Ship from `at`, or `""` when it has no delivery address, is stopped, or an older release pinned it away from Ship. */
export function shipKeyOf(record: OrderRecord, at: string): string {
  return deliveryOf(record) && !record.shipPin && !stopped(record) ? `${at} ${record.paidOrder.orderId}` : "";
}

/** Applies one change to the order's current version and raises it, so the new version waits for Ship; a stale version changes nothing. */
async function change(
  collection: Pick<OrdersCollection, "getVersioned" | "compareAndSet">, orderId: string, revision: number,
  edit: (record: OrderRecord) => OrderRecord | OwnerChange, most = 8, gate?: boolean,
): Promise<OwnerChange> {
  for (let tries = 0; tries < most; tries++) {
    const current = await collection.getVersioned(orderId);
    if (!current) throw new Error("Invalid order");
    if (gate !== undefined && stopped(current.value, gate)) return "stopped";
    if ((current.value.revision ?? 1) !== revision) return "outdated";
    const next = edit(current.value);
    if (typeof next === "string") return next;
    if ((await collection.compareAndSet(orderId, current.revision, { ...next, emailKey: emailKeyOf(next.paidOrder), revision: revision + 1, shipKey: shipKeyOf(next, utcTimestamp()) })).applied) return "saved";
  }
  throw new Error("Order busy");
}

/**
 * Records the owner's corrected delivery address and raises the order's version.
 * Refuses an order with no address, an outdated version, an unsupported country, or a malformed US ZIP.
 */
export function correctDelivery(
  collection: Pick<OrdersCollection, "getVersioned" | "compareAndSet">,
  orderId: string, revision: number, raw: unknown, shippingCountries: readonly string[],
): Promise<OwnerChange> {
  return change(collection, orderId, revision, record => {
    if (!deliveryOf(record)) return "invalid";
    // A Completed order's address is locked; completing raised the version, so an open form is out of date.
    if (record.completed) return "outdated";
    let delivery: CheckoutDeliveryAddress;
    try { delivery = normalizeCheckoutDelivery(raw); } catch { return "invalid"; }
    if (!shippingCountries.includes(delivery.country) || (delivery.country === "US" && !isValidUsPostalCode(delivery.postalCode))) return "invalid";
    return { ...record, delivery };
  });
}

/** Optional short text such as a carrier: blank is none, null is unusable. */
function note(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return !trimmed ? undefined : trimmed.length <= 64 && !/[\u0000-\u001f\u007f]/.test(trimmed) ? trimmed : null;
}

/** Marks a Processing order Completed: by the owner's hand, carrier and tracking number optional, or by a label Ship bought. */
export function completeOrder(
  collection: Pick<OrdersCollection, "getVersioned" | "compareAndSet">,
  orderId: string, revision: number, raw: unknown, at: string, most?: number,
): Promise<OwnerChange> {
  return change(collection, orderId, revision, record => {
    if (record.completed) return "outdated";
    const values = isRecord(raw) ? raw : {};
    const carrier = note(values.carrier), tracking = note(values.tracking);
    if (!optional(values.notifyCustomer, bool) || carrier === null || tracking === null) return "invalid";
    const { trackKey: _tk, ...rest } = record, key = `${at} ${orderId}`, norm = normalizeTrackingPair(carrier, tracking);
    const seq = record.trackSeq ?? 0, first = record.notified === undefined;
    const mint = !first && values.notifyCustomer !== false && seq < MAX_TRACKING_UPDATES &&
      isMaterialTrackingChange(carrier, tracking, record.notified, record.notifiedConfirmed);
    return { ...rest, shippedKey: key, completed: { at, ...carrier && { carrier }, ...tracking && { tracking } },
      ...(first || mint) && { notified: norm, notifiedConfirmed: true, trackSeq: first ? 0 : seq + 1 }, ...mint && { trackKey: key } };
  }, most, false);
}

/** Reads or monotonically advances the courier-acknowledged `order.tracking_updated` key in `order_numbers`. */
export async function trackingAck(numbers: OrderNumbers | undefined, after?: string): Promise<string | undefined> {
  if (!numbers?.getVersioned) return;
  for (let i = 0; i < 4; i++) {
    const row = await numbers.getVersioned("trackKey" as never) as { revision: string; value?: { trackKey?: string } } | null, cur = row?.value?.trackKey;
    if (!after || cur! >= after) return cur;
    if ((await numbers.compareAndSet("trackKey" as never, row?.revision ?? null, { trackKey: after } as never)).applied) return after;
  }
}

/** The owner moves a Completed order back to Processing; its carrier, tracking and completion time are cleared. */
export async function reopenOrder(
  collection: Pick<OrdersCollection, "getVersioned" | "compareAndSet">, orderId: string, revision: number, nowMs = Date.now(), ack?: string | OrderNumbers,
): Promise<OwnerChange> {
  const ackAfter = str(ack) ? ack : await trackingAck(ack);
  return change(collection, orderId, revision, record => {
    if (!record.completed) return "outdated";
    const { completed, shippedKey: _sk, trackKey, ...rest } = backfillNotified(record), completedMs = Date.parse(completed!.at);
    if (!record.settledOnce && !rest.trackSeq && !trackKey && completedMs > nowMs - TRACKING_SETTLED_MS) {
      const { notified: _n, notifiedConfirmed: _nc, ...fresh } = rest;
      return fresh;
    }
    return { ...rest, settledOnce: true, ...trackKey && !(ackAfter && trackKey <= ackAfter) && { notifiedConfirmed: false } };
  }, undefined, true);
}

export function orderContact(order: PaidOrder) {
  return order.contactSnapshot?.contact;
}

/** Where the order goes now: the owner's correction, else the address typed at checkout. */
export function deliveryOf(record: OrderRecord): CheckoutDeliveryAddress | undefined {
  return record.delivery ?? orderContact(record.paidOrder)?.delivery;
}

/** The frozen billing copy; orders paid before billing was recorded have none. */
export function billingOf(record: OrderRecord): CheckoutDeliveryAddress | undefined {
  return orderContact(record.paidOrder)?.billing;
}

/** Billing equals the current delivery address, field for field. */
export function billingMatchesDelivery(record: OrderRecord): boolean {
  const billing = billingOf(record), delivery = deliveryOf(record);
  return !!billing && !!delivery && canonical(billing) === canonical(delivery);
}

/** What agents and Ship both see of an order: who it is, its version and status, the test mark, where it goes and who to tell. */
export function orderFacts(record: OrderRecord) {
  const order = record.paidOrder;
  return {
    orderId: order.orderId, number: record.number ?? null, version: record.revision ?? 1,
    status: record.completed ? "completed" : "processing", test: order.mode !== "live",
    shipTo: deliveryOf(record) ?? null, email: orderContact(order)?.email ?? null,
    completed: record.completed ?? null,
  };
}

const str = (v: unknown): v is string => typeof v === "string";
const bool = (v: unknown) => typeof v === "boolean";
const count = (v: unknown, min: number) => v === undefined || (Number.isSafeInteger(v) && (v as number) >= min);
const completion = (v: unknown) => isRecord(v) && text(v.at) && optional(v.carrier, c => note(c) === c) && optional(v.tracking, t => note(t) === t);
const trackingPair = (v: unknown) => v === null || (isRecord(v) && str(v.carrier) && str(v.tracking));

export function checkOrder(item: { id: string; data: OrderRecord }): OrderRecord {
  const record = item.data;
  const order = admit(record?.paidOrder, true);
  if (order.orderId !== item.id || !count(record.number, FIRST_ORDER_NUMBER) || !count(record.revision, 1) ||
      !count(record.trackSeq, 0) || !optional(record.completed, completion) || !optional(record.notified, trackingPair) ||
      !optAll([record.emailKey, record.trackKey], str) || !optAll([record.notifiedConfirmed, record.settledOnce], bool)) throw new Error("Invalid order");
  if (record.delivery !== undefined) normalizeCheckoutDelivery(record.delivery);
  return record;
}

/** Every kept order in order-id order. Scans at most 100 pages of 100 and fails closed on a malformed record. */
export async function listOrders(collection: Pick<OrdersCollection, "query">): Promise<OrderRecord[]> {
  const orders: OrderRecord[] = [];
  await scanAll(collection, item => orders.push(checkOrder(item)));
  return orders.sort((a, b) => a.paidOrder.orderId < b.paidOrder.orderId ? -1 : a.paidOrder.orderId > b.paidOrder.orderId ? 1 : 0);
}

type OrdersWhere = Record<string, string | null | { gt?: string; lt?: string }>;
export type OrdersCursor = { kind: "p" | "l"; key: string };

/**
 * Visits kept orders through the paidKey index, newest payment first (or oldest with "asc"), 100 a read, until visit
 * answers false. Orders kept before paidKey sort as EmDash sorts a missing value. Fails closed on a repeated cursor.
 */
export async function walkOrders(collection: Pick<OrdersCollection, "query">, visit: (record: OrderRecord) => unknown, where?: OrdersWhere, order: "asc" | "desc" = "desc"): Promise<void> {
  let cursor: string | undefined;
  do {
    const result = await collection.query({ ...(where && { where }), orderBy: { paidKey: order }, limit: 100, cursor });
    for (const item of result.items) if (await visit(checkOrder(item)) === false) return;
    cursor = result.hasMore ? result.cursor : undefined;
  } while (cursor);
}

/** One page of kept orders from offset in walkOrders order, and how many match; never reads past the page. */
export async function pageOrders(collection: Pick<OrdersCollection, "query" | "count">, offset: number, where?: OrdersWhere, size = 25, order?: "asc" | "desc"): Promise<{ orders: OrderRecord[]; total: number }> {
  const orders: OrderRecord[] = [];
  let skip = offset;
  await walkOrders(collection, record => skip-- > 0 || orders.push(record) < size, where, order);
  return { orders, total: await collection.count(where) };
}

/**
 * One page of kept orders after an optional keyset anchor in walkOrders order, plus total and hasMore.
 * Modern paidKey orders seek directly by range query; legacy orders without paidKey bridge cleanly across the boundary.
 */
export async function cursorPageOrders(
  collection: Pick<OrdersCollection, "query" | "count">,
  where: OrdersWhere | undefined,
  size: number,
  order: "asc" | "desc",
  after?: OrdersCursor,
): Promise<{ orders: OrderRecord[]; total: number; hasMore: boolean }> {
  const need = size + 1, desc = order === "desc", rows: OrderRecord[] = [];
  const take = (items: { id: string; data: OrderRecord }[]) => { for (const i of items) rows.push(rows.length < size ? checkOrder(i) : i.data); };
  const q = async (w: OrdersWhere | undefined, lim = need) => take((await collection.query({ ...w && { where: w }, orderBy: { paidKey: order }, limit: lim })).items);
  if (!after) await q(where);
  else if (after.kind === "p") {
    await q({ ...where, paidKey: desc ? { lt: after.key } : { gt: after.key } });
    if (!desc && rows.length < need) await q({ ...where, paidKey: null }, need - rows.length);
  } else {
    await walkOrders(collection, r => {
      if ((desc ? r.paidOrder.orderId < after.key : r.paidOrder.orderId > after.key) && rows.push(r) >= need) return false;
    }, { ...where, paidKey: null }, order);
    if (desc && rows.length < need) await q({ ...where, paidKey: { gt: "" } }, need - rows.length);
  }
  return { orders: rows.slice(0, size), total: await collection.count(where), hasMore: rows.length > size };
}

/** Shopper-safe order summary, shown by the order lookup page. */
export interface ShopperOrderSummary {
  orderId: string;
  receiptId: string;
  number: number | null;
  status: "processing" | "completed";
  paidAt: string | null;
  total: PaidOrder["total"];
  lines: PaidOrder["lines"];
  choices: NonNullable<PaidOrder["variantSelections"]>;
  pricing: {
    merchandiseSubtotal: PaidOrder["total"];
    couponDiscount: PaidOrder["total"];
    netMerchandise: PaidOrder["total"];
    shipping: { mode: "free" | "flat"; charge: PaidOrder["total"] };
    /** Absent when no tax answer priced the order. */
    tax?: PaidOrder["total"];
    finalTotal: PaidOrder["total"];
  } | null;
  delivery: CheckoutDeliveryAddress | null;
  phone: string | null;
  completed: OrderCompletion | null;
}

/** Projects one order record for the shopper; omits internal IDs, test flags and provider bindings. */
export function projectShopperOrder(record: OrderRecord): ShopperOrderSummary {
  const order = record.paidOrder, p = order.pricing, phone = orderContact(order)?.phone;
  const { orderId, number, status, shipTo: delivery, completed } = orderFacts(record);
  const pricing = p ? (({ merchandiseSubtotal, couponDiscount, netMerchandise, shipping: { mode, charge }, tax, finalTotal }) =>
    ({ merchandiseSubtotal, couponDiscount, netMerchandise, shipping: { mode, charge }, ...tax && { tax }, finalTotal }))(p) : null;
  return structuredClone({
    orderId, receiptId: order.receiptId, number, status: status as "completed" | "processing",
    paidAt: order.paidAt ?? null, total: order.total, lines: order.lines, choices: order.variantSelections ?? [],
    pricing, delivery, phone: str(phone) ? phone : null, completed,
  });
}

/**
 * The kept order with this number whose frozen checkout email is this email (case-folded), or null.
 * Reads only that email's orders through the emailKey index.
 */
export async function findOrderByNumberAndEmail(
  collection: Pick<OrdersCollection, "query">,
  number: number,
  emailKey: string,
): Promise<OrderRecord | null> {
  let found: OrderRecord | null = null;
  const match = (item: { id: string; data: OrderRecord }) => {
    const record = checkOrder(item);
    if (record.number === number && emailKeyOf(record.paidOrder) === emailKey) found = record;
  };
  // Only the email's own orders: every order since commerce#248 has its emailKey, and no store kept one before it
  // (the owner approved on 2026-11-24), so a missed lookup never reads any other order.
  await scanAll(collection, match, { emailKey });
  return found;
}
