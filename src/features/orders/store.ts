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

function text(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= 1024;
}
function money(value: unknown): boolean {
  try { normalizeMoney(value); return true; } catch { return false; }
}
function optional(value: unknown, check: (v: unknown) => boolean): boolean {
  return value === undefined || check(value);
}
const textList = (v: unknown) => Array.isArray(v) && v.every(text);
function line(v: unknown): boolean {
  return isRecord(v) && text(v.catalogItemId) && text(v.name) && Number.isSafeInteger(v.quantity) &&
    (v.quantity as number) > 0 && money(v.unitPrice);
}
function pricing(v: unknown): boolean {
  return isRecord(v) && money(v.merchandiseSubtotal) && money(v.couponDiscount) && money(v.netMerchandise) &&
    money(v.finalTotal) && isRecord(v.shipping) && money(v.shipping.charge);
}
/**
 * Everything Orders shows or packs from must be well formed before a copy is kept for good.
 * A copy already kept before the contact check keeps any object there; the detail shows "No address".
 */
function admit(order: PaidOrder, kept = false): PaidOrder {
  const o = order as unknown;
  if (!isRecord(o) || o.schema !== PAID_ORDER_SCHEMA || !text(o.orderId) || !text(o.receiptId) || !text(o.attemptId) ||
      !Array.isArray(o.lines) || !o.lines.length || !o.lines.every(line) || !money(o.total) ||
      !optional(o.paymentId, text) || !optional(o.paidAt, text) || !optional(o.mode, m => m === "test" || m === "live") || !optional(o.ticketIds, textList) ||
      !optional(o.attributes, isRecord) || !optional(o.pricing, pricing) || !optional(o.variantSelections, v => Array.isArray(v) && v.every(isRecord)) ||
      !optional(o.contactSnapshot, kept ? isRecord : isCheckoutContactSnapshot)) throw new Error("Invalid paid order");
  return order;
}
// Key order can differ between a live hand-off and a stored copy read back.
function same(kept: OrderRecord | null, order: PaidOrder) {
  return kept && canonical(kept.paidOrder) === canonical(order) ? "duplicate" : "conflict";
}
function emailKeyOf(order: PaidOrder): string {
  const raw = orderContact(order)?.email;
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

/** Orders' receiving side of the Checkout to Orders handoff. The first copy is kept for good. */
export function createPaidOrderReceiver(collection: Pick<OrdersCollection, "get" | "getVersioned" | "compareAndSet">, numbers?: OrderNumbers): PaidOrderReceiver {
  return {
    async receive(order, finance) {
      admit(order);
      const kept = await collection.get(order.orderId);
      if (kept) return same(kept, order);
      // A number taken for an order that lost the race is skipped, never reused.
      const number = numbers ? { number: await takeOrderNumber(numbers) } : {};
      const at = utcTimestamp(), first: OrderRecord = { paidOrder: structuredClone(order), emailKey: emailKeyOf(order), ...number, revision: 1, paidKey: `${at} ${order.orderId}` }, record = finance ? withFinance(first, finance, at) : first;
      if ((await collection.compareAndSet(order.orderId, null, { ...record, shipKey: shipKeyOf(record, at) })).applied) return "stored";
      return same(await collection.get(order.orderId), order);
    },
    // The order's version stays, so a form the owner has open still saves.
    async finance(orderId, finance) {
      for (let tries = 0; tries < 5; tries++) {
        const kept = await collection.getVersioned(orderId), before = kept?.value.finance?.seq ?? 0;
        if (before >= finance.seq) return;
        if (kept && (await collection.compareAndSet(orderId, kept.revision, withFinance(kept.value, finance, utcTimestamp()))).applied) return;
      }
      throw new Error("Order busy");
    },
    async status(orderId) {
      const kept = await collection.get(orderId);
      return kept
        ? {
            status: kept.completed ? "completed" : "processing",
            completed: kept.completed ?? null,
            number: kept.number ?? null,
            test: kept.paidOrder?.mode !== "live",
          }
        : null;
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
    const update = { ...current.value, emailKey: emailKeyOf(current.value.paidOrder), number: await takeOrderNumber(numbers) };
    if ((await collection.compareAndSet(record.paidOrder.orderId, current.revision, update)).applied) numbered++;
  }
  return numbered;
}

type OwnerChange = "saved" | "outdated" | "invalid";

/** Not shipped yet, and its money went back in full or is disputed: Ship is not offered it. One already shipped still reaches Ship, or Ship would label it again. */
export const stopped = ({ completed, finance }: OrderRecord) => !completed && /^(refunded|voided|dispute)/.test(finance?.state ?? "");

/** The order with the newest word on its money: news when more went back and not when none did after all, out of Ship's line while stopped, and in it again after. */
function withFinance(record: OrderRecord, finance: OrderFinance, at: string): OrderRecord {
  const next = { ...record, finance, refundedKey: finance.refunded > (record.finance?.refunded ?? 0) ? `${at} ${record.paidOrder.orderId}` : finance.refunded ? record.refundedKey : undefined };
  return stopped(next) || stopped(record) ? { ...next, shipKey: shipKeyOf(next, at) } : next;
}

/** The order's place in line for Ship from `at`, or `""` when it has no delivery address, is stopped, or an older release pinned it away from Ship. */
export function shipKeyOf(record: OrderRecord, at: string): string {
  return deliveryOf(record) && !record.shipPin && !stopped(record) ? `${at} ${record.paidOrder.orderId}` : "";
}

/** Applies one change to the order's current version and raises it, so the new version waits for Ship; a stale version changes nothing. */
async function change(
  collection: Pick<OrdersCollection, "getVersioned" | "compareAndSet">, orderId: string, revision: number,
  edit: (record: OrderRecord) => OrderRecord | OwnerChange, most = 8,
): Promise<OwnerChange> {
  for (let tries = 0; tries < most; tries++) {
    const current = await collection.getVersioned(orderId);
    if (!current) throw new Error("Invalid order");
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
    if (carrier === null || tracking === null) return "invalid";
    return { ...record, shippedKey: `${at} ${orderId}`, completed: { at, ...(carrier && { carrier }), ...(tracking && { tracking }) } };
  }, most);
}

/** The owner moves a Completed order back to Processing; its carrier, tracking and completion time are cleared. */
export function reopenOrder(
  collection: Pick<OrdersCollection, "getVersioned" | "compareAndSet">, orderId: string, revision: number,
): Promise<OwnerChange> {
  return change(collection, orderId, revision, ({ completed, shippedKey, ...record }) => completed ? record : "outdated");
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

const count = (v: unknown, min: number) => v === undefined || (Number.isSafeInteger(v) && (v as number) >= min);
const completion = (v: unknown) => isRecord(v) && text(v.at) && optional(v.carrier, c => note(c) === c) && optional(v.tracking, t => note(t) === t);

export function checkOrder(item: { id: string; data: OrderRecord }): OrderRecord {
  const record = item.data;
  const order = admit(record?.paidOrder, true);
  if (order.orderId !== item.id || !count(record.number, FIRST_ORDER_NUMBER) || !count(record.revision, 1) ||
      !optional(record.completed, completion) || !optional(record.emailKey, v => typeof v === "string")) throw new Error("Invalid order");
  if (record.delivery !== undefined) normalizeCheckoutDelivery(record.delivery);
  return record;
}

/** Every kept order in order-id order. Scans at most 100 pages of 100 and fails closed on a malformed record. */
export async function listOrders(collection: Pick<OrdersCollection, "query">): Promise<OrderRecord[]> {
  const orders: OrderRecord[] = [];
  await scanAll(collection, item => orders.push(checkOrder(item)));
  return orders.sort((a, b) => later(b.paidOrder.orderId, a.paidOrder.orderId));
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
  const need = size + 1;
  const desc = order === "desc";
  const rows: OrderRecord[] = [];
  const take = (items: { id: string; data: OrderRecord }[]) => {
    for (const item of items) rows.push(rows.length < size ? checkOrder(item) : item.data);
  };
  if (!after) {
    take((await collection.query({ ...(where && { where }), orderBy: { paidKey: order }, limit: need })).items);
  } else if (after.kind === "p") {
    take((await collection.query({ where: { ...where, paidKey: desc ? { lt: after.key } : { gt: after.key } }, orderBy: { paidKey: order }, limit: need })).items);
    if (!desc && rows.length < need) {
      take((await collection.query({ where: { ...where, paidKey: null }, orderBy: { paidKey: "asc" }, limit: need - rows.length })).items);
    }
  } else {
    await walkOrders(collection, record => {
      if ((desc ? record.paidOrder.orderId < after.key : record.paidOrder.orderId > after.key) && rows.push(record) >= need) return false;
    }, { ...where, paidKey: null }, order);
    if (desc && rows.length < need) {
      take((await collection.query({ where: { ...where, paidKey: { gt: "" } }, orderBy: { paidKey: "desc" }, limit: need - rows.length })).items);
    }
  }
  return { orders: rows.slice(0, size), total: await collection.count(where), hasMore: rows.length > size };
}

/** Sorts the later of two strings first. */
function later(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0;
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
  const order = record.paidOrder;
  const p = order.pricing, phone = orderContact(order)?.phone;
  const { orderId, number, status, shipTo, completed } = orderFacts(record);
  return structuredClone({
    orderId,
    receiptId: order.receiptId,
    number,
    status: status as "completed" | "processing",
    paidAt: order.paidAt ?? null,
    total: order.total,
    lines: order.lines,
    choices: order.variantSelections ?? [],
    pricing: p
      ? {
          merchandiseSubtotal: p.merchandiseSubtotal,
          couponDiscount: p.couponDiscount,
          netMerchandise: p.netMerchandise,
          shipping: { mode: p.shipping.mode, charge: p.shipping.charge },
          ...(p.tax ? { tax: p.tax } : {}),
          finalTotal: p.finalTotal,
        }
      : null,
    delivery: shipTo,
    phone: typeof phone === "string" ? phone : null,
    completed,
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
