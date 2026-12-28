import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { utcTimestamp } from "../../shared/clock.js";
import { isRecord, parseUtf8Json } from "../../shared/record.js";
import { loadCheckoutContactRequirements } from "../store-settings/kernel/index.js";
import { billingMatchesDelivery, billingOf, completeOrder, correctDelivery, cursorPageOrders, orderContact, orderFacts, pageOrders, ORDER_NUMBERS_COLLECTION, ORDERS_COLLECTION, reopenOrder, type OrderNumbers, type OrderRecord, type OrdersCollection, type OrdersCursor } from "./store.js";

/** Private JSON route for agents and the CLI: the Orders page's reads and owner changes. */
export const ORDERS_API_ROUTE = "orders";
const PAGE = 50;
const CURSOR_PREFIX = "ord1_";
const MAX_CURSOR = 2048;

type OrdersOrder = "newest" | "oldest";

function encodeCursor(order: OrdersOrder, kind: OrdersCursor["kind"], key: string): string {
  return CURSOR_PREFIX + btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify([1, order, kind, key])))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeCursor(raw: unknown, order: OrdersOrder): OrdersCursor | null {
  if (typeof raw !== "string" || raw.length > MAX_CURSOR || !raw.startsWith(CURSOR_PREFIX)) return null;
  const body = raw.slice(CURSOR_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{8,}$/.test(body) || body.length % 4 === 1) return null;
  try {
    const binary = atob(body.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - body.length % 4) % 4));
    const parsed = parseUtf8Json(Uint8Array.from(binary, c => c.charCodeAt(0)));
    if (!Array.isArray(parsed) || parsed.length !== 4 || parsed[0] !== 1 || parsed[1] !== order ||
        (parsed[2] !== "p" && parsed[2] !== "l") || typeof parsed[3] !== "string" || !parsed[3] || parsed[3].length > 1100 ||
        encodeCursor(order, parsed[2], parsed[3]) !== raw) return null;
    return { kind: parsed[2], key: parsed[3] };
  } catch {
    return null;
  }
}

/** One order for agents: the frozen paid order's facts and what Orders keeps beside it. */
function apiOrder(record: OrderRecord) {
  const order = record.paidOrder;
  return {
    ...orderFacts(record), paidAt: order.paidAt ?? null, total: order.total, lines: order.lines,
    choices: order.variantSelections ?? [], phone: orderContact(order)?.phone ?? null,
    billTo: billingOf(record) ?? null, billToMatchesShipTo: billingMatchesDelivery(record),
    finance: record.finance ?? null,
  };
}

function invalid(): never {
  throw new Error("Invalid orders request");
}

/**
 * list (optional status, cursor or offset, and order: "oldest" by default, as before, or "newest"
 * for the Orders page's order; 50 a page), show, complete (optional carrier and
 * tracking), reopen and address (Correct address, to a country the store ships to).
 * Changes name the order version they were read at, like the Orders page's forms, so
 * a stale change does nothing.
 */
export async function ordersApi(route: SandboxedRouteContext, ctx: PluginContext): Promise<unknown> {
  const role = route.user?.role;
  if (typeof role !== "number" || role < 40) throw new Error("Orders require an Editor or Administrator");
  const input = route.input;
  if (!isRecord(input)) invalid();
  const act = typeof input.action === "string" ? input.action : "";
  const allowed = { list: "status,offset,cursor,order", show: "orderId", complete: "orderId,version,carrier,tracking,notifyCustomer", reopen: "orderId,version", address: "orderId,version,address" }[act];
  if (typeof allowed !== "string" || Object.keys(input).some(k => k !== "action" && !allowed.split(",").includes(k))) invalid();
  const collection = ctx.storage[ORDERS_COLLECTION] as OrdersCollection;
  if (act === "list") {
    const { status, offset, cursor, order } = input;
    if ((status !== undefined && status !== "processing" && status !== "completed") ||
        (order !== undefined && order !== "newest" && order !== "oldest") ||
        (offset !== undefined && (cursor !== undefined || !Number.isSafeInteger(offset) || (offset as number) < 0))) invalid();
    const dir = (order ?? "oldest") as OrdersOrder, sqlOrder = dir === "newest" ? "desc" : "asc";
    const where = status && { shippedKey: status === "completed" ? { gt: "" } : null };
    const after = cursor === undefined ? undefined : decodeCursor(cursor, dir) ?? invalid();
    const { orders, total, hasMore } = offset !== undefined
      ? { ...await pageOrders(collection, offset as number, where, PAGE, sqlOrder), hasMore: false }
      : await cursorPageOrders(collection, where, PAGE, sqlOrder, after);
    const last = hasMore ? orders.at(-1) : undefined;
    const nextCursor = last ? encodeCursor(dir, last.paidKey ? "p" : "l", last.paidKey || last.paidOrder.orderId) : undefined;
    const next = offset !== undefined ? ((offset as number) + PAGE < total ? (offset as number) + PAGE : undefined) : nextCursor && !after ? PAGE : undefined;
    return { orders: orders.map(apiOrder), total, ...next !== undefined && { next }, ...nextCursor && { nextCursor } };
  }
  const id = input.orderId, version = input.version as number;
  if (typeof id !== "string" || !id || id.length > 1024) invalid();
  if (act === "show") { const kept = await collection.get(id); return { order: kept ? apiOrder(kept) : null }; }
  if (!Number.isSafeInteger(version) || version < 1) invalid();
  if (act === "complete" && input.notifyCustomer !== undefined && typeof input.notifyCustomer !== "boolean") invalid();
  if (!await collection.get(id)) return { result: "not_found" };
  const result = act === "complete"
    ? await completeOrder(collection, id, version, input, utcTimestamp())
    : act === "address"
      ? await correctDelivery(collection, id, version, input.address, (await loadCheckoutContactRequirements(ctx.settings)).shippingCountries)
      : await reopenOrder(collection, id, version, undefined, ctx.storage[ORDER_NUMBERS_COLLECTION] as OrderNumbers);
  return { result, order: apiOrder((await collection.get(id))!) };
}
