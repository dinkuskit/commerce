import type { PluginContext, StorageCollection } from "emdash";
import { utcTimestamp, wholeEpochSeconds } from "../../shared/clock.js";
import { canonical, isRecord } from "../../shared/record.js";
import { refuseRoute } from "../../shared/refuse.js";
import type { PaidOrderReceiver } from "../../handoffs/paid-order.js";
import { readHostProofKeyRing, verifyFinancialEvent, type FinancialEventEvidence } from "./host-proof.js";
import { accountOf, findLocked } from "./host-services.js";
import { completeOrder, endedRemind, paidOf, release } from "./orchestrate.js";
import { orderFinance, paidOrderOf } from "./paid-orders.js";
import { createCheckoutPaymentAssociationPort } from "./storage.js";
import type { CheckoutAttempt, CheckoutRecord, FinancialEffect, FinancialSummary } from "./types.js";

/**
 * Money (docs/contracts/host-seam.md). Payments signs each provider operation, the store's own code carries it here, and
 * this is the only door that makes an order paid. The operation, what it adds up to, the paid order and the note that
 * Orders has yet to hear of it are one conditional write of the cart's row, so they all happen or none do.
 */
export const CHECKOUT_FINANCIAL_ROUTE = "checkout/financial-event";
const TRIES = 5;
/** Rows one background check publishes. */
const DRAINED = 2;

/**
 * What an attempt's money adds up to: a function of which operations were recorded and nothing else, so the order
 * providers report them in never changes the answer. An operation that did not match the lock never counts.
 */
export function financialSummary(effects: readonly FinancialEffect[]): FinancialSummary {
  const review = new Set<string>(), counted = new Map<string, number>();
  for (const { operationType, providerOpId, amountMinor, review: wrong } of effects) {
    const id = operationType + ":" + providerOpId, seen = counted.get(id);
    if (wrong || seen !== undefined) review.add(wrong ?? "CONFLICTING_REPLAY");
    if (!wrong) counted.set(id, Math.min(seen ?? amountMinor, amountMinor));
  }
  const by = (t: string) => [...counted].filter(([k]) => k.startsWith(t + ":"));
  const of = (t: FinancialEventEvidence["operationType"]) => by(t).map(([, m]) => m);
  const ids = (t: string) => by(t).map(([k]) => k.slice(t.length + 1));
  const sum = (ms: number[]) => ms.reduce((a, b) => a + b, 0);
  const captures = of("capture"), captured = sum(captures), authorized = of("authorization").length, voids = of("void"), full = sum(of("full_refund")), back = full + sum(of("partial_refund"));
  const opened = ids("dispute_opened"), losses = of("dispute_lost"), closed = [...ids("dispute_won"), ...ids("dispute_lost")];
  const refunded = Math.min(captured, back + (authorized ? 0 : sum(voids)));
  if (voids.length && authorized && captured) review.add("VOID_AND_CAPTURE");
  if (back > captured) review.add(captured ? "OVER_REFUND" : "REFUND_BEFORE_CAPTURE");
  if (full && back < captured) review.add("REFUND_MISMATCH");
  if (captures.length > 1) review.add("EXCESS_CAPTURE");
  if (closed.some((id, i) => !opened.includes(id) || closed.indexOf(id) < i)) review.add("DISPUTE_MISMATCH");
  return { captured, refunded, lost: sum(losses), review: [...review].sort(), state: opened.some(id => !closed.includes(id)) ? "disputed" : losses.length ? "dispute_lost"
    : voids.length && refunded === captured ? "voided" : captured ? refunded === captured ? "refunded" : refunded ? "partially_refunded" : "paid"
      : authorized ? "authorized" : "pending" };
}

/** Why an authentic operation does not count toward this lock, or nothing. */
function mismatch(event: FinancialEventEvidence, { payment }: CheckoutAttempt, lockVersion: number): string | undefined {
  const account = accountOf(payment.bindingRef), { operationType: type, amountMinor } = event;
  return event.provider !== account?.provider || event.merchantAccountId !== account.merchantAccountId ? "MERCHANT_MISMATCH"
    : event.lockVersion !== lockVersion ? "LOCK_MISMATCH"
    : event.mode !== account.mode ? "MODE_MISMATCH" : event.storeId !== account.storeId ? "STORE_MISMATCH"
    : event.currency !== payment.total.currency ? "CURRENCY_MISMATCH"
    : !amountMinor || /^(auth|cap|void)/.test(type) && String(amountMinor) !== payment.total.minor ? "AMOUNT_MISMATCH" : undefined;
}

type Carts = StorageCollection<CheckoutRecord>;

/**
 * `POST checkout/financial-event`: `{ evidence, proof }`. Nothing is read about the order, or written, until the proof
 * holds. The same operation again is a duplicate. One that does not match the lock, or a second paid checkout of one
 * cart, goes to payment review and makes no order.
 */
export async function applyFinancialEvent(ctx: PluginContext, input: unknown, orders?: PaidOrderReceiver) {
  const { evidence, proof, ...extra } = isRecord(input) ? input : {}, ring = await readHostProofKeyRing(ctx.settings);
  if (!ring || Object.keys(extra).length || !await verifyFinancialEvent(evidence, proof, ring)) refuseRoute("BAD_PROOF", "This event is not proven.", 403);
  const event = evidence as FinancialEventEvidence, { orderId } = event, carts = ctx.storage.checkout_carts as Carts;
  const runtime = { carts, paymentAssociations: createCheckoutPaymentAssociationPort(ctx.storage.checkout_payment_associations as never) };
  for (let tries = 0; tries < TRIES; tries++) {
    const found = await findLocked(runtime, orderId);
    if (!found) refuseRoute("LOCK_NOT_FOUND", "No locked order has this ID.", 404);
    const { cartId, attempt, lockVersion, stored: { version, record } } = found, held = attempt.finance?.effects ?? {};
    const answer = (result: string, { state, captured, refunded, lost, review }: FinancialSummary) => ({ orderId, result, state, captured, refunded, lost, review });
    const wrong = mismatch(event, attempt, lockVersion);
    const key = [event.operationType, event.providerOpId, event.amountMinor, ...wrong ? [canonical(event)] : []].join(":");
    if (Object.hasOwn(held, key)) {
      await publish(carts, cartId, version, record, orders).catch(() => {});
      return answer("duplicate", attempt.finance!);
    }
    const effects = { ...held, [key]: { ...event, ...(wrong && { review: wrong }) } }, money = financialSummary(Object.values(effects));
    const notices = attempt.finance?.paidTwiceNotices;
    const next: CheckoutAttempt = { ...attempt, finance: { ...money, effects, ...(notices && { paidTwiceNotices: notices }) } };
    const paid = paidOf(record), winId = record.paymentWinner?.attemptId ?? paid?.attemptId;
    let paymentWinner = record.paymentWinner;
    if (money.captured > money.refunded + money.lost) {
      const opId = Object.values(effects).find(each => each.operationType === "capture" && !each.review)!.providerOpId;
      if (!winId) {
        completeOrder({}, next, attempt, attempt.attemptId, opId);
        paymentWinner = { attemptId: attempt.attemptId, orderId: next.order!.orderId, captureOpId: opId, capturedAt: next.order!.paidAt! };
      } else if (winId !== attempt.attemptId) {
        next.finance!.review = [...new Set([...money.review, "SECOND_PAYMENT"])].sort();
        if (!notices?.some(n => n.providerOpId === event.providerOpId)) {
          next.finance!.paidTwiceNotices = [...notices ?? [], { winnerAttemptId: winId, winnerOrderId: record.paymentWinner?.orderId ?? paid!.order!.orderId, duplicateAttemptId: attempt.attemptId, providerOpId: event.providerOpId, amountMinor: event.amountMinor }];
        }
      }
    } else if (money.captured && (attempt.phase === "paying" || attempt.phase === "cancelling")) release(next, "refunded", wholeEpochSeconds());
    const after: CheckoutRecord = { ...record, ...endedRemind(record, next, attempt.phase === "released"), ...(paymentWinner && { paymentWinner }),
      attempts: record.attempts.map(each => each === attempt ? next : each),
      ...(paid || next.order) && { outboxKey: record.outboxKey ?? `${utcTimestamp()} ${cartId}` } };
    const written = await carts.compareAndSet(cartId, version, after);
    if (!written.applied) continue;
    // The money is recorded. Whatever stops Orders hearing of it now, the background check tells it within a minute or two.
    await publish(carts, cartId, written.revision, after, orders).catch(() => {});
    return answer(next.finance!.review.length ? "review" : "applied", next.finance!);
  }
  refuseRoute("BUSY", "This order is busy. Send the event again.", 503);
}

/**
 * Hands Orders the cart's paid order and what its money adds up to, then clears the row's place in line, unless the row
 * changed meanwhile. Safe to repeat.
 */
async function publish(carts: Carts, cartId: string, revision: string, { outboxKey, ...record }: CheckoutRecord, orders?: PaidOrderReceiver): Promise<void> {
  if (!outboxKey || !orders) return;
  for (const attempt of record.attempts) if (attempt.order) {
    const money = orderFinance(record.attempts, attempt), receipt = await orders.receive(paidOrderOf(attempt.order), money);
    // Orders never replaces its first copy, so the owner is told when it differs.
    if (receipt !== "stored") await orders.finance?.(attempt.order.orderId, receipt === "conflict" ? { ...money, review: [...money.review, "ORDER_CONFLICT"] } : money);
  }
  await carts.compareAndSet(cartId, revision, record);
}

/** The background check's share: the rows waiting longest, whose publishing was cut short. One that fails goes to the back of the line. */
export async function drainOutbox(ctx: PluginContext, orders?: PaidOrderReceiver): Promise<void> {
  const carts = ctx.storage.checkout_carts as Carts;
  // Text, never a number: EmDash's index cannot serve a numeric range.
  for (const { id } of (await carts.query({ where: { outboxKey: { gt: "" } }, orderBy: { outboxKey: "asc" }, limit: DRAINED })).items) {
    const row = await carts.getVersioned(id);
    if (row) await publish(carts, id, row.revision, row.value, orders).catch(() => carts.compareAndSet(id, row.revision, { ...row.value, outboxKey: `${utcTimestamp()} ${id}` }));
  }
}
