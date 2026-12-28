import type { StorageCollection } from "emdash";
import { scanAll } from "../../shared/scan.js";
import { PAID_ORDER_SCHEMA, type OrderFinance, type PaidOrder, type PaidOrderReceipt } from "../../handoffs/paid-order.js";
import type { CheckoutAttempt, CheckoutExecution, CheckoutRecord, CommerceOrder } from "./types.js";

/** The Checkout to Orders message for one paid order, built from Checkout's own record. */
export function paidOrderOf(order: CommerceOrder): PaidOrder {
  return { schema: PAID_ORDER_SCHEMA, ...structuredClone(order) };
}

/** What an order's money adds up to, with the review of every checkout of its cart given here: the order is where the owner sees it. */
export function orderFinance(attempts: readonly CheckoutAttempt[], { finance }: CheckoutAttempt): OrderFinance {
  const all = attempts.flatMap(attempt => attempt.finance ?? []), { state = "pending", captured = 0, refunded = 0, lost = 0 } = finance ?? {};
  return { state, captured, refunded, lost, review: [...new Set(all.flatMap(({ review }) => review))].sort(),
    seq: all.reduce((total, { effects }) => total + Object.keys(effects).length, 0) };
}

/** What Orders answered, or "unavailable" when it could not be reached. Without an Orders receiver there is nothing to hand to. */
export type PaidOrderHandoffResult = PaidOrderReceipt | "unavailable";

/** Hands a paid attempt's order to Orders. Never changes the shopper's outcome; reports whether Orders durably accepted it. */
export async function handOffPaidOrder(e: CheckoutExecution, attempt: CheckoutAttempt, attempts: readonly CheckoutAttempt[] = [attempt]): Promise<PaidOrderHandoffResult> {
  if (!e.paidOrders || !attempt.order) return "stored";
  try { return await e.paidOrders.receive(paidOrderOf(attempt.order), attempts.some(each => each.finance) ? orderFinance(attempts, attempt) : undefined); } catch { return "unavailable"; }
}

/**
 * Every paid order Checkout holds, for Orders to bring in what it is missing. One whose cart is still in the outbox is left
 * to the background check, which brings its money with it.
 * Scans at most 100 pages of 100 checkouts and fails closed on a malformed
 * record, a repeated order id or a repeated cursor.
 */
export async function listPaidOrders(carts: Pick<StorageCollection<CheckoutRecord>, "query">): Promise<PaidOrder[]> {
  const orders: PaidOrder[] = [], ids = new Set<string>();
  await scanAll(carts, ({ data }) => {
    if (!Array.isArray(data.attempts)) throw new Error("Invalid aggregate");
    if (!data.outboxKey) for (const a of data.attempts) {
      const o = a.order;
      if (!o) continue;
      if (a.phase !== "paid" || o.attemptId !== a.attemptId || !o.orderId || !o.receiptId || ids.has(o.orderId)) throw new Error("Invalid order");
      ids.add(o.orderId); orders.push(paidOrderOf(o));
    }
  });
  return orders;
}
