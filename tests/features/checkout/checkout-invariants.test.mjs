import assert from "node:assert/strict";
import test from "node:test";
import { reconcileCheckout, startCheckout } from "../../../dist/features/checkout/index.js";
import corpus from "./chaos-corpus.json" with { type: "json" };
import { fixture, openStore, withSyntheticCheckoutContact } from "./fixture.mjs";

const lines = [{ catalogItemId: "one", quantity: 1 }];
const input = withSyntheticCheckoutContact(lines);

function setup(t) {
  const { db, store } = openStore(":memory:");
  t.after(() => db.close());
  const f = fixture(store);
  let serial = 0;
  f.execution.createAttemptId = () => `attempt-${++serial}`;
  t.mock.method(f.execution.payments, "ensureSession");
  return f;
}

function* schedules(ids) {
  yield ids;
  let seed = corpus.seed;
  for (let run = 0; run < 12; run++) {
    const copy = [...ids];
    for (let i = copy.length - 1; i > 0; i--) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const j = Math.floor((seed / 2 ** 32) * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    yield copy;
  }
}

// Synthetic provider only: callbacks notify Commerce; authoritative lookup determines
// payment. A confirmed void fences capture, and a stale void cannot undo a capture.
function deliver(state, id, price) {
  if (state.seen.has(id)) return;
  state.seen.add(id);
  const { kind, amount } = corpus.events[id];
  if (state.voided) return;
  if (kind === "void" && !state.captured) {
    state.voided = true;
    state.pending = 0;
  } else if (kind === "capture" && !state.captured) {
    state.captured = price;
    state.debits.clearing += price;
    state.credits.sales += price;
  } else if (kind === "refund" && state.pending + state.refunded + amount <= price) {
    state.pending += amount;
  }
  if (state.captured && state.pending) {
    state.refunded += state.pending;
    state.debits.returns += state.pending;
    state.credits.clearing += state.pending;
    state.pending = 0;
  }
}

const sum = account => Object.values(account).reduce((a, b) => a + b, 0);
for (const trace of corpus.traces) {
  test(`${trace.style}-style normalized payment replays (seed ${corpus.seed})`, async t => {
    for (const ids of schedules(trace.ids)) {
      const f = setup(t);
      const first = await startCheckout(f.execution, "cart", input);
      const price = Number(first.payment.total.minor);
      const state = {
        seen: new Set(), voided: false, captured: 0, pending: 0, refunded: 0,
        debits: { clearing: 0, returns: 0 }, credits: { sales: 0, clearing: 0 },
      };
      let inventory;
      let stored;
      for (const [index, id] of ids.entries()) {
        const prefix = ids.slice(0, index + 1).join(",");
        const replay = state.seen.has(id) && structuredClone(state);
        deliver(state, id, price);
        if (replay) assert.deepEqual(state, replay, prefix);
        const { captured, refunded, debits, credits, voided } = state;
        assert.ok(refunded <= captured && captured <= price, prefix);
        assert.equal(sum(debits), sum(credits), prefix);
        assert.equal(debits.clearing - credits.clearing, captured - refunded, prefix);

        f.setPayment(voided ? "expired-unpaid" : captured ? "paid" : "open");
        const attempt = await reconcileCheckout(f.execution, "cart", first.attemptId, { handoff: "stored" });
        assert.equal(attempt.phase, voided ? "released" : captured ? "paid" : "paying", prefix);
        const previous = stored;
        stored = await f.execution.store.read("cart");
        if (replay) assert.deepEqual(stored, previous, prefix);
        assert.equal(stored.record.attempts.filter(a => a.order).length, captured ? 1 : 0, prefix);
        assert.equal(Number(attempt.order?.total.minor ?? 0), captured, prefix);
        inventory = 1;
        for (const hold of f.holds.values()) {
          if (hold.state === "reserved") inventory -= hold.request.requirements[0].quantity;
        }
        assert.ok(inventory >= 0, prefix);
        assert.equal(inventory, voided ? 1 : 0, prefix);
        assert.equal(f.sessions.size, 1, prefix);
        assert.equal(f.execution.payments.ensureSession.mock.callCount(), 1, prefix);
      }
      if (ids === trace.ids) {
        assert.deepEqual({ captured: state.captured, refunded: state.refunded, inventory }, trace.expected);
      }
    }
  });
}

test("100% coupon settles once without Payments; a late-paid sibling supersedes a pending free retry", async t => {
  const free = withSyntheticCheckoutContact({ lines, addons: [{
    from: "dinkus-coupons", codes: ["FREE"], lines: [{ item: "one", price: "75", qty: 1, off: "75" }],
  }] });
  const f = setup(t);
  const e = f.execution;
  const original = await startCheckout(e, "retry", input);
  f.setPayment("expired-unpaid");
  assert.equal((await reconcileCheckout(e, "retry", original.attemptId)).phase, "released");
  e.pricing = {
    paymentPricingSchema: "dinkuskit.commerce.checkout-pricing/v1",
    resolveShippingConfiguration: async () => ({ configurationId: "free", revision: 1, mode: "free" }),
  };
  const paid = await startCheckout(e, "free", free);
  assert.equal(paid.order.total.minor, "0");
  assert.equal((await startCheckout(e, "free", free)).order.orderId, paid.order.orderId);
  assert.equal((await e.store.read("free")).record.attempts.length, 1);

  f.setStock("ambiguous"); // Hold succeeded; the response was lost.
  const pending = await startCheckout(e, "retry", free, original.attemptId);
  assert.equal(pending.phase, "reserving");
  assert.equal(pending.payment.total.minor, "0");
  f.setPayment("paid");
  const late = await reconcileCheckout(e, "retry", original.attemptId, { handoff: "stored" });
  assert.equal(late.order.total.minor, "75");
  assert.equal((await reconcileCheckout(e, "retry", pending.attemptId)).attemptId, original.attemptId);
  const { record } = await e.store.read("retry");
  assert.deepEqual(record.attempts.filter(a => a.order).map(a => a.order), [late.order]);
  assert.equal(f.holds.get(pending.attemptId).state, "released");
  assert.equal(f.sessions.size, 1);
  assert.equal(e.payments.ensureSession.mock.callCount(), 1);
});
