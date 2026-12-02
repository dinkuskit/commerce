import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { utcTimestamp } from "../../shared/clock.js";
import { isRecord } from "../../shared/record.js";
import { loadCheckoutContactRequirements } from "../store-settings/kernel/index.js";
import { billingMatchesDelivery, billingOf, completeOrder, correctDelivery, orderContact, orderFacts, pageOrders, ORDERS_COLLECTION, reopenOrder, type OrderRecord, type OrdersCollection } from "./store.js";

/** Private JSON route for agents and the CLI: the Orders page's reads and owner changes. */
export const ORDERS_API_ROUTE = "orders";
const PAGE = 50;

/** One order for agents: the frozen paid order's facts and what Orders keeps beside it. */
function apiOrder(record: OrderRecord) {
  const order = record.paidOrder;
  return {
    ...orderFacts(record), paidAt: order.paidAt ?? null, total: order.total, lines: order.lines,
    choices: order.variantSelections ?? [], phone: orderContact(order)?.phone ?? null,
    billTo: billingOf(record) ?? null, billToMatchesShipTo: billingMatchesDelivery(record),
  };
}

function invalid(): never {
  throw new Error("Invalid orders request");
}

/**
 * list (optional status, offset and order: "oldest" by default, as before, or "newest"
 * for the Orders page's order; 50 a page), show, complete (optional carrier and
 * tracking), reopen and address (Correct address, to a country the store ships to).
 * Changes name the order version they were read at, like the Orders page's forms, so
 * a stale change does nothing.
 */
export async function ordersApi(route: SandboxedRouteContext, ctx: PluginContext): Promise<unknown> {
  // EmDash already requires content:edit_any, and the admin scope for API tokens; this is the Orders page's own check.
  const role = route.user?.role;
  if (typeof role !== "number" || role < 40) throw new Error("Orders require an Editor or Administrator");
  const input = route.input;
  if (!isRecord(input)) invalid();
  const allowed = { list: "action,status,offset,order", show: "action,orderId", complete: "action,orderId,version,carrier,tracking", reopen: "action,orderId,version", address: "action,orderId,version,address" }[typeof input.action == "string" ? input.action : ""];
  // Only the action's own name: ["complete"] or "toString" would pick a key set and then fall through to reopen.
  if (typeof allowed != "string" || Object.keys(input).some(key => !allowed.split(",").includes(key))) invalid();
  const collection = ctx.storage[ORDERS_COLLECTION] as OrdersCollection;
  if (input.action === "list") {
    const { status, offset = 0, order } = input;
    if ((status !== undefined && status !== "processing" && status !== "completed") || (order !== undefined && order !== "newest" && order !== "oldest") || !Number.isSafeInteger(offset) || (offset as number) < 0) invalid();
    const start = offset as number;
    // "newest" is the Orders page's own read (pageOrders descending); anything else keeps the oldest-first read.
    const { orders, total } = await pageOrders(collection, start, status && { shippedKey: status === "completed" ? { gt: "" } : null }, PAGE, order === "newest" ? "desc" : "asc");
    return { orders: orders.map(apiOrder), total, ...(start + PAGE < total ? { next: start + PAGE } : {}) };
  }
  const id = input.orderId, version = input.version as number;
  if (typeof id !== "string" || !id || id.length > 1024) invalid();
  if (input.action === "show") {
    const kept = await collection.get(id);
    return { order: kept ? apiOrder(kept) : null };
  }
  if (!Number.isSafeInteger(version) || version < 1) invalid();
  if (!await collection.get(id)) return { result: "not_found" };
  const result = input.action === "complete"
    ? await completeOrder(collection, id, version, input, utcTimestamp())
    : input.action === "address"
      ? await correctDelivery(collection, id, version, input.address, (await loadCheckoutContactRequirements(ctx.settings)).shippingCountries)
      : await reopenOrder(collection, id, version);
  return { result, order: apiOrder((await collection.get(id))!) };
}
