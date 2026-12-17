import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cartGuestCheckout,
  prepareGuestCheckout,
  reconcileCheckout,
  reconcilePaymentWakes,
  startCheckout,
  startGuestCheckout,
  statusGuestCheckout,
} from '../../../dist/features/checkout/index.js';
import { cart, fixture, openStore, withSyntheticCheckoutContact } from './fixture.mjs';

// Recovery after an interrupted payment, a duplicate callback or a Worker restart: each must settle to one
// order per paid attempt, and a pass that could not finish must say so instead of reading as healthy.

function collection() {
  const map = new Map();
  let rev = 0;
  return {
    map,
    async get(id) { return structuredClone(map.get(id)?.value ?? null); },
    async put(id, value) { map.set(id, { revision: String(++rev), value: structuredClone(value) }); },
    async getVersioned(id) { const e = map.get(id); return e ? { revision: e.revision, value: structuredClone(e.value) } : null; },
    async compareAndSet(id, revision, value) {
      const cur = map.get(id);
      if ((cur?.revision ?? null) !== revision) return { applied: false };
      map.set(id, { revision: String(++rev), value: structuredClone(value) });
      return { applied: true };
    },
    async query() { return { items: [...map].map(([id, e]) => ({ id, data: structuredClone(e.value) })), hasMore: false }; },
  };
}

/** A guest runtime whose clock, Payments answer and Payments reachability the test controls. */
async function guestCheckout(t) {
  const opened = openStore(':memory:');
  t.after(() => opened.db.close());
  const f = fixture(opened.store, false);
  const carts = collection(), capabilities = collection();
  const associations = new Map(), sessions = new Map();
  const state = { clock: 10_000, payment: 'open', paymentsDown: false, lookups: 0, creates: 0 };
  let seq = 0;
  const answer = (request, create) => {
    if (state.paymentsDown) throw new Error('payments offline');
    let entry = sessions.get(request.attemptId);
    if (!entry && create) {
      state.creates++;
      entry = { request: structuredClone(request), session: { sessionId: 'sess-' + request.attemptId, redirectUrl: 'https://checkout.stripe.com/test', createdAt: state.clock, expiresAt: state.clock + 1800 } };
      sessions.set(request.attemptId, entry);
    }
    if (!entry || state.payment === 'unknown') return { outcome: 'unknown' };
    return { outcome: state.payment, attemptId: request.attemptId, total: entry.request.total, session: entry.session, ...(state.payment === 'paid' ? { paymentId: 'pay-' + request.attemptId } : {}) };
  };
  const payments = {
    async ensureSession(request) { return answer(request, true); },
    async lookup(request) { state.lookups++; return answer(request, false); },
  };
  const received = [];
  const runtime = {
    siteUrl: 'https://shop.example',
    carts, capabilities,
    catalog: f.execution.catalog,
    paymentAssociations: {
      async claim(record) { if (associations.has(record.attemptId)) return false; associations.set(record.attemptId, structuredClone(record)); return true; },
      async get(id) { return structuredClone(associations.get(id) ?? null); },
    },
    paidOrders: { async receive(order) { received.push(structuredClone(order)); return received.length === 1 ? 'stored' : 'duplicate'; } },
    host: {
      siteUrl: 'https://shop.example',
      paymentBindingRef: 'stripe-test-binding',
      resolvePayments: async () => payments,
      resolveAvailabilityProvider: f.execution.availability.resolveProvider,
      loadCheckoutContactRequirements: f.execution.loadCheckoutContactRequirements,
      createAttemptId: () => 'att_' + ++seq,
      now: () => state.clock,
    },
  };
  const prepared = await prepareGuestCheckout(runtime, {});
  const headers = { [prepared.capability.header]: prepared.capability.capability };
  assert.equal((await cartGuestCheckout(runtime, { lines: [{ catalogItemId: 'one', quantity: 1 }], version: null }, headers)).ok, true);
  const stored = () => [...carts.map.values()][0].value.attempts;
  return { runtime, headers, state, stored, received };
}

test('a payment past its local deadline reads as a recoverable failure on every read, is never released locally, and settles once Payments answers', async t => {
  const { runtime, headers, state, stored, received } = await guestCheckout(t);
  const started = await startGuestCheckout(runtime, withSyntheticCheckoutContact({}), headers);
  assert.equal(started.checkout.state, 'pending');
  assert.equal(started.checkout.redirectUrl, 'https://checkout.stripe.com/test');
  const attemptId = started.checkout.attemptId;

  // Payments unreachable while the session is still open: the shopper can still pay, so this stays pending.
  state.paymentsDown = true;
  const open = await cartGuestCheckout(runtime, {}, headers);
  assert.equal(open.checkout.state, 'pending');
  assert.equal(open.checkout.redirectUrl, 'https://checkout.stripe.com/test');
  assert.equal(open.checkout.unavailable, null);

  // The deadline passes and Payments still cannot say how the session ended. The cart read used to answer a
  // healthy "pending" with no way to pay; it now reports what the status check reports.
  state.clock += 1800;
  for (const outage of [() => { state.paymentsDown = true; }, () => { state.paymentsDown = false; state.payment = 'unknown'; }]) {
    outage();
    const cartRead = await cartGuestCheckout(runtime, {}, headers);
    const statusRead = await statusGuestCheckout(runtime, {}, headers);
    for (const read of [cartRead, statusRead]) {
      assert.equal(read.ok, true);
      assert.equal(read.checkout.state, 'recoverable-failure');
      assert.deepEqual(read.checkout.unavailable, { code: 'PAYMENTS_UNAVAILABLE', message: read.checkout.unavailable.message });
      assert.equal(read.checkout.redirectUrl, null);
      // The attempt is kept: a local clock never releases it or lets a second one start.
      assert.equal(read.checkout.attemptId, attemptId);
      assert.equal(read.checkout.retryAfter, null);
    }
    assert.deepEqual(cartRead.checkout, statusRead.checkout);
    assert.deepEqual(stored().map(attempt => [attempt.attemptId, attempt.phase, attempt.session?.sessionId]), [[attemptId, 'paying', 'sess-' + attemptId]]);
  }
  const frozen = await cartGuestCheckout(runtime, { lines: [{ catalogItemId: 'two', quantity: 1 }], version: (await cartGuestCheckout(runtime, {}, headers)).cart.version }, headers);
  assert.equal(frozen.error.code, 'CHECKOUT_FROZEN');
  assert.equal(state.creates, 1);

  // Payments answers at last: the shopper had paid just before the deadline. One order, on the same attempt.
  state.payment = 'paid';
  const paid = await cartGuestCheckout(runtime, {}, headers);
  assert.equal(paid.checkout.state, 'paid');
  assert.equal(paid.checkout.order.orderId, 'order:' + attemptId);
  assert.equal((await statusGuestCheckout(runtime, {}, headers)).checkout.order.orderId, 'order:' + attemptId);
  assert.equal(stored().length, 1);
  assert.equal(new Set(received.map(order => order.orderId)).size, 1);
  assert.equal(state.creates, 1);
});

test('a payment that Payments confirms expired after the deadline is released once and only then retried', async t => {
  const { runtime, headers, state, stored } = await guestCheckout(t);
  const started = await startGuestCheckout(runtime, withSyntheticCheckoutContact({}), headers);
  state.clock += 5000;
  state.payment = 'expired-unpaid';
  const released = await cartGuestCheckout(runtime, {}, headers);
  assert.equal(released.checkout.state, 'released-retry');
  assert.equal(released.checkout.retryAfter, started.checkout.attemptId);
  assert.equal(released.checkout.unavailable, null);
  state.payment = 'open';
  const retry = await startGuestCheckout(runtime, withSyntheticCheckoutContact({}), headers);
  assert.equal(retry.checkout.state, 'pending');
  assert.notEqual(retry.checkout.attemptId, started.checkout.attemptId);
  assert.deepEqual(stored().map(attempt => attempt.phase), ['released', 'paying']);
});

function wakeHarness(t) {
  const opened = openStore(':memory:');
  t.after(() => opened.db.close());
  const f = fixture(opened.store);
  const associations = new Map();
  f.execution.paymentAssociations = {
    async claim(record) { if (!associations.has(record.attemptId)) associations.set(record.attemptId, structuredClone(record)); return true; },
    async get(id) { return structuredClone(associations.get(id) ?? null); },
  };
  const kept = new Map();
  const orders = { down: false, calls: 0 };
  // Orders' receiver: keeps the first copy, answers duplicate for the same copy and conflict for another.
  f.execution.paidOrders = { async receive(order) {
    orders.calls++;
    if (orders.down) throw new Error('orders write interrupted');
    const copy = JSON.stringify(order);
    if (!kept.has(order.orderId)) { kept.set(order.orderId, copy); return 'stored'; }
    return kept.get(order.orderId) === copy ? 'duplicate' : 'conflict';
  } };
  const pending = [];
  const acknowledged = [];
  const port = {
    async list() { return [...pending]; },
    async acknowledge(wake) {
      acknowledged.push(wake.eventId + '#' + wake.deliveryGeneration);
      const index = pending.findIndex(item => item.eventId === wake.eventId && item.deliveryGeneration === wake.deliveryGeneration);
      if (index >= 0) pending.splice(index, 1);
      return true;
    },
  };
  const wake = (attemptId, eventId, deliveryGeneration = 1) => ({ eventId, attemptId, bindingRef: 'stripe-test-binding', deliveryGeneration, wokeAt: 1000 });
  const pass = (execution = f.execution) => reconcilePaymentWakes(execution, execution.paymentAssociations, port);
  return { f, kept, orders, pending, acknowledged, wake, pass };
}

test('a paid attempt whose Orders handoff was interrupted keeps every duplicate callback until Orders has the one order', async t => {
  const { f, kept, orders, pending, acknowledged, wake, pass } = wakeHarness(t);
  const attempt = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  f.setPayment('paid');
  // The same payment is announced three times: a duplicate event and a redelivery of the first.
  pending.push(wake(attempt.attemptId, 'evt-paid'), wake(attempt.attemptId, 'evt-paid-duplicate'), wake(attempt.attemptId, 'evt-paid', 2));

  // The Worker records the payment, then Orders' write is interrupted before the order is handed over.
  orders.down = true;
  const interrupted = await pass();
  assert.deepEqual(interrupted.map(result => [result.status, result.reason]), [['retained', 'unavailable'], ['retained', 'unavailable'], ['retained', 'unavailable']]);
  assert.deepEqual(acknowledged, []);
  assert.equal(kept.size, 0);
  const recorded = (await f.execution.store.read('guest-cart')).record.attempts;
  assert.deepEqual(recorded.map(a => a.phase), ['paid']);
  // The shopper's own read is unchanged by the Orders outage, and the read does not acknowledge anything.
  assert.equal((await reconcileCheckout(f.execution, 'guest-cart', attempt.attemptId)).phase, 'paid');
  assert.deepEqual(acknowledged, []);

  // A restarted Worker has nothing in memory: a fresh execution over the same stored checkout, with Payments
  // no longer answering for this attempt. The stored order is what is handed over, so no second order is minted.
  const restarted = { ...f.execution, resolvePayments: async () => ({ ensureSession: async () => { throw new Error('must not create'); }, lookup: async () => { throw new Error('must not look up a recorded payment'); } }) };
  orders.down = false;
  const settled = await pass(restarted);
  assert.deepEqual(settled.map(result => result.status), ['acknowledged', 'acknowledged', 'acknowledged']);
  assert.deepEqual(acknowledged, ['evt-paid#1', 'evt-paid-duplicate#1', 'evt-paid#2']);
  assert.deepEqual([...kept.keys()], ['order:' + attempt.attemptId]);
  assert.deepEqual(JSON.parse(kept.get('order:' + attempt.attemptId)), { schema: 'dinkuskit.commerce.paid-order/v1', ...recorded[0].order });
  assert.deepEqual((await f.execution.store.read('guest-cart')).record.attempts, recorded);
  assert.equal(f.counts().releaseCalls, 0);
  assert.deepEqual(await pass(restarted), []);
});

test('a callback for an order Orders holds a different copy of is retained as a mismatch, never acknowledged', async t => {
  const { f, kept, pending, acknowledged, wake, pass } = wakeHarness(t);
  const attempt = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  f.setPayment('paid');
  kept.set('order:' + attempt.attemptId, JSON.stringify({ orderId: 'order:' + attempt.attemptId, total: { currency: 'USD', minor: '1' } }));
  pending.push(wake(attempt.attemptId, 'evt-paid'));
  for (let run = 0; run < 2; run++) {
    assert.deepEqual((await pass()).map(result => [result.status, result.reason]), [['retained', 'mismatch']]);
  }
  assert.deepEqual(acknowledged, []);
  assert.equal(pending.length, 1);
});

test('a wake list that cannot be read is a failed pass, not an empty one', async t => {
  const { f, pending, acknowledged, wake, pass } = wakeHarness(t);
  const attempt = await startCheckout(f.execution, 'guest-cart', withSyntheticCheckoutContact(cart));
  f.setPayment('paid');
  pending.push(wake(attempt.attemptId, 'evt-paid'));
  const offline = { async list() { throw new Error('wakes list offline'); }, async acknowledge() { throw new Error('must not acknowledge'); } };
  // It used to resolve [] here, which a caller could not tell from "nothing was waiting".
  await assert.rejects(reconcilePaymentWakes(f.execution, f.execution.paymentAssociations, offline), /wakes list offline/);
  assert.deepEqual((await f.execution.store.read('guest-cart')).record.attempts.map(a => a.phase), ['paying']);
  // A pass cancelled before it starts is still an empty pass, and the next pass settles the waiting wake.
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await reconcilePaymentWakes(f.execution, f.execution.paymentAssociations, offline, aborted.signal), []);
  assert.deepEqual((await pass()).map(result => result.status), ['acknowledged']);
  assert.deepEqual(acknowledged, ['evt-paid#1']);
});
