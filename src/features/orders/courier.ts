import type { PluginContext, StorageCollection } from "emdash";
import { ORDERS_COLLECTION, billingOf, orderFacts, type OrderRecord, type OrdersCollection } from "./store.js";
import { cut, lineOptions } from "../../shared/line-text.js";
import { jsonBytes } from "../../shared/record.js";
import { readMany } from "../../shared/read-many.js";
import { refuse } from "../../shared/refuse.js";
import type { Money } from "../catalog/kernel/index.js";
import type { AddonUse, CheckoutRecord } from "../checkout/kernel/index.js";

/**
 * Commerce's courier outbox (dinkuskit/courier docs/doors.md; order-shipped-outbox-20261122, store-emails-plugin-20261122):
 * news for the store's other plugins. `order.shipped` is an order marked Completed (Reviews, Store emails), `order.paid`
 * a paid order Commerce stored, `order.refunded` an order whose money went back, in part or in full, and `cart.left` a checkout left unpaid with something in the cart (Store emails).
 * Only the store's courier calls it, from the store's own code with nobody signed in, so the buyer's email never
 * leaves the store.
 */
export const COURIER_OUTBOX_ROUTE = "courier/outbox";
/** News is given once it is a minute old, so one saved a moment later under an earlier time is never passed by. */
const SETTLED_MS = 60_000;
/** Each topic's indexed key, `<time> <id>`: the bookmark is the last key given. */
const KEYS: Record<string, "shippedKey" | "paidKey" | "refundedKey" | "leftKey"> = { "order.shipped": "shippedKey", "order.paid": "paidKey", "order.refunded": "refundedKey", "cart.left": "leftKey" };

export interface CourierOutboxItem<T> {
  id: string;
  at: string;
  data: T;
}

export interface CourierOrderShippedLine {
  productId: string;
  productName: string;
  quantity: number;
}

export interface CourierOrderShippedData {
  orderId: string;
  number: number | null;
  test: boolean;
  shippedAt: string;
  email: string | null;
  name: string | null;
  carrier: string | null;
  tracking: string | null;
  lines: CourierOrderShippedLine[];
  moreLines?: number;
}

export interface CourierOrderPaidLine {
  catalogItemId: string;
  productId: string;
  sku: string | null;
  name: string;
  options: string;
  quantity: number;
  unitPrice: Money;
}

export interface CourierOrderPaidData {
  orderId: string;
  number: number | null;
  test: boolean;
  email: string | null;
  name: string | null;
  shipTo: ReturnType<typeof orderFacts>["shipTo"];
  lines: CourierOrderPaidLine[];
  moreLines?: number;
  subtotal: Money | null;
  discount: Money | null;
  shipping: Money | null;
  tax: Money | null;
  total: Money;
  addons: readonly AddonUse[];
  attributes: Readonly<Record<string, string>> | null;
}

export interface CourierOrderRefundedLine {
  catalogItemId: string;
  name: string;
  options: string;
  quantity: number;
}

export interface CourierOrderRefundedData {
  orderId: string;
  number: number | null;
  test: boolean;
  email: string | null;
  name: string | null;
  refunded: Money;
  total: Money;
  lines: CourierOrderRefundedLine[];
  moreLines?: number;
}

export interface CourierCartLeftLine {
  name: string;
  quantity: number;
  options: string;
}

export interface CourierCartLeftData {
  email: string;
  ticked: boolean;
  link: string;
  stopLink: string;
  lines: CourierCartLeftLine[] | null;
  moreLines?: number;
}

/**
 * Each `readMany` call reads at most 80 IDs to stay under D1's 100-parameter ceiling, and the sandbox allows 30
 * storage calls per request. Keep `order.paid` SKU reads well within that budget (at most 10 calls = 800 IDs) by
 * deferring later orders on the page with `more: true` and advancing `next` only to the last emitted order.
 */
const MAX_SKU_IDS_PER_PAGE = 80 * 10;
const MAX_SKU_IDS_WITHOUT_GET_MANY = 16;
const MAX_OUTBOX_LINES = 50;

type CatalogSkuCollection = {
  get?(id: string): Promise<{ sku?: unknown } | null>;
  getMany?(ids: string[]): Promise<Map<string, { sku?: unknown }>>;
};

function selectPaidPage(items: readonly { id: string; data: OrderRecord }[], maxSkuIds = MAX_SKU_IDS_PER_PAGE): {
  selected: readonly { id: string; data: OrderRecord }[];
  skuIds: readonly string[];
  deferred: boolean;
} {
  const selected: { id: string; data: OrderRecord }[] = [];
  const seen = new Set<string>();
  for (const entry of items) {
    const lineIds = entry.data.paidOrder.lines.slice(0, MAX_OUTBOX_LINES).map(line => line.catalogItemId);
    const added = new Set<string>();
    for (const id of lineIds) if (!seen.has(id)) added.add(id);
    if (selected.length > 0 && seen.size + added.size > maxSkuIds) {
      return { selected, skuIds: [...seen], deferred: true };
    }
    for (const id of added) seen.add(id);
    selected.push(entry);
  }
  return { selected, skuIds: [...seen], deferred: false };
}

async function loadLineSkus(ctx: PluginContext, ids: readonly string[]): Promise<Map<string, string | null>> {
  const skus = new Map<string, string | null>();
  const catalog = ctx.storage.catalog_items as CatalogSkuCollection | undefined;
  if (!catalog || !ids.length) return skus;
  if (typeof catalog.getMany === "function") {
    const found = await readMany(batch => catalog.getMany!(batch), ids);
    for (const id of ids) {
      const sku = found.get(id)?.sku;
      skus.set(id, typeof sku === "string" && sku.trim() ? sku : null);
    }
    return skus;
  }
  if (typeof catalog.get === "function") {
    for (const id of ids) {
      const row = await catalog.get(id);
      skus.set(id, typeof row?.sku === "string" && row.sku.trim() ? row.sku : null);
    }
  }
  return skus;
}

/**
 * The courier refuses a whole batch when one item is over 8 KB of JSON, and the receiver's bookmark then never moves, so
 * that topic would stop for good. An item keeps at most 50 lines, and drops lines from the end while the whole item is
 * over 7,500 bytes; `moreLines` counts the lines left out.
 */
function fit<T extends { data: { lines: unknown[] | null; moreLines?: number } }>(item: T): T {
  const lines = item.data.lines, all = lines?.length ?? 0;
  lines?.splice(MAX_OUTBOX_LINES);
  while (lines?.length && jsonBytes(item) > 7500) lines.pop();
  if (lines && lines.length < all) item.data.moreLines = all - lines.length;
  return item;
}

function shipped(record: OrderRecord): CourierOutboxItem<CourierOrderShippedData> {
  const order = record.paidOrder, at = record.completed!.at, { email, shipTo, number, test } = orderFacts(record);
  return fit({ id: `${order.orderId}:shipped`, at, data: {
    orderId: order.orderId, number, test, shippedAt: at, email, name: (shipTo ?? billingOf(record))?.name ?? null,
    carrier: record.completed!.carrier ?? null, tracking: record.completed!.tracking ?? null,
    // A size or colour is reviewed as its product, under the id the product page shows.
    lines: order.lines.map(line => ({ productId: order.variantSelections?.find(v => v.catalogItemId === line.catalogItemId)?.productId ?? line.catalogItemId, productName: cut(line.name), quantity: line.quantity })),
  } as CourierOrderShippedData });
}

function paid(record: OrderRecord, skus: ReadonlyMap<string, string | null>): CourierOutboxItem<CourierOrderPaidData> {
  const order = record.paidOrder, pricing = order.pricing, { email, shipTo, number, test } = orderFacts(record);
  return fit({ id: `${order.orderId}:paid`, at: record.paidKey!.split(" ")[0]!, data: {
    orderId: order.orderId, number, test, email, name: (shipTo ?? billingOf(record))?.name ?? null, shipTo,
    lines: order.lines.map(line => ({
      catalogItemId: line.catalogItemId,
      productId: order.variantSelections?.find(v => v.catalogItemId === line.catalogItemId)?.productId ?? line.catalogItemId,
      sku: skus.get(line.catalogItemId) ?? null,
      name: cut(line.name), options: cut(lineOptions(order, line.catalogItemId)), quantity: line.quantity, unitPrice: line.unitPrice,
    })),
    subtotal: pricing?.merchandiseSubtotal ?? null, discount: +(pricing?.couponDiscount.minor ?? 0) ? pricing!.couponDiscount : null,
    shipping: pricing?.shipping.charge ?? null, tax: pricing?.tax ?? null, total: order.total, addons: order.addons ?? [], attributes: order.attributes ?? null,
  } as CourierOrderPaidData });
}

/** One item per new total, so a second refund is news again and a repeat is not. `refunded` is everything given back so far. */
function refunded(record: OrderRecord): CourierOutboxItem<CourierOrderRefundedData> {
  const order = record.paidOrder, { email, shipTo, number, test } = orderFacts(record), minor = String(record.finance!.refunded);
  return fit({ id: `${order.orderId}:refunded:${minor}`, at: record.refundedKey!.split(" ")[0]!, data: {
    orderId: order.orderId, number, test, email, name: (shipTo ?? billingOf(record))?.name ?? null, refunded: { ...order.total, minor }, total: order.total,
    lines: order.lines.map(line => ({ catalogItemId: line.catalogItemId, name: cut(line.name), options: cut(lineOptions(order, line.catalogItemId)), quantity: line.quantity })),
  } as CourierOrderRefundedData });
}

function left(id: string, record: CheckoutRecord): CourierOutboxItem<CourierCartLeftData> {
  // The checkout the link was made for, never a later one: its key stops that checkout's email only.
  const attempt = record.attempts.find(a => a.attemptId === record.leftAttempt)!, link = record.leftLink!;
  // The items are listed when the cart still holds what the shopper took to checkout.
  const same = JSON.stringify(record.cart?.lines) === JSON.stringify(attempt.cart);
  return fit({ id: `${id}:left`, at: record.leftKey!.split(" ")[0]!, data: {
    email: attempt.contactSnapshot!.contact.email, ticked: !!record.news, link, stopLink: `${link}&stop=1`,
    lines: same ? attempt.payment.lines.map(line => ({ name: cut(line.name), quantity: line.quantity, options: cut(line.options ?? "") })) : null,
  } as CourierCartLeftData });
}

/** `POST courier/outbox`: a topic's news after the courier's bookmark, oldest first. */
export async function courierOutbox(route: { input: unknown; user?: unknown }, ctx: PluginContext) {
  if (route.user) throw refuse("COURIER_ONLY", "Only the store's courier may use this door.", 403);
  const input = route.input as Record<string, unknown> | null;
  if (input?.courier !== 1 || input.op !== "since") throw refuse("BAD_COURIER_REQUEST", "This is not a courier request.", 400);
  const topic = input.topic as string, key = Object.hasOwn(KEYS, topic) ? KEYS[topic] : undefined;
  if (!key) throw refuse("UNKNOWN_TOPIC", "Commerce sends order.shipped, order.paid, order.refunded and cart.left.", 404);
  const after = typeof input.after === "string" ? input.after : null;
  const limit = Number.isInteger(input.limit) ? Math.min(Math.max(input.limit as number, 1), 100) : 50;
  const query = { where: { [key]: { gt: after ?? "", lt: new Date(Date.now() - SETTLED_MS).toISOString() } }, orderBy: { [key]: "asc" }, limit };
  const page = await (key === "leftKey" ? ctx.storage.checkout_carts as StorageCollection<CheckoutRecord> : ctx.storage[ORDERS_COLLECTION] as OrdersCollection)
    .query(query as never) as { items: { id: string; data: OrderRecord & CheckoutRecord }[]; hasMore: boolean };
  if (key === "paidKey") {
    const catalog = ctx.storage.catalog_items as CatalogSkuCollection | undefined;
    const maxSkuIds = !catalog || typeof catalog.getMany === "function" ? MAX_SKU_IDS_PER_PAGE : MAX_SKU_IDS_WITHOUT_GET_MANY;
    const { selected, skuIds, deferred } = selectPaidPage(page.items, maxSkuIds);
    const skus = await loadLineSkus(ctx, skuIds);
    const items = selected.map(({ data }) => paid(data, skus));
    return { courier: 1, items, next: selected.at(-1)?.data.paidKey ?? after, more: page.hasMore || deferred };
  }
  const items = page.items.map(({ id, data }) => key === "leftKey" ? left(id, data) : key === "refundedKey" ? refunded(data) : shipped(data));
  return { courier: 1, items, next: page.items.at(-1)?.data[key] ?? after, more: page.hasMore };
}
