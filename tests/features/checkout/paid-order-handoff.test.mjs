import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  reconcileCheckout,
  startCheckout,
} from '../../../dist/features/checkout/index.js';
import { cart, fixture, openStore, settlePayment, withSyntheticCheckoutContact } from './fixture.mjs';

function receiver(fail = false) {
  const received = [];
  return { received, setFail: v => { fail = v; }, async receive(order) {
    if (fail) throw new Error('Orders storage offline');
    received.push(structuredClone(order));
    return 'stored';
  } };
}

test('Checkout hands Orders one paid-order record built from its own frozen order', async () => {
  const { store } = openStore(join(mkdtempSync(join(tmpdir(), 'handoff-')), 'db'));
  const f = fixture(store);
  const orders = receiver();
  f.execution.paidOrders = orders;
  f.setPayment('paid');
  const paid = await startCheckout(f.execution, 'cart', withSyntheticCheckoutContact(cart));
  assert.equal(paid.phase, 'paid');
  assert.equal(orders.received.length, 1);
  const [record] = orders.received;
  assert.equal(record.schema, 'dinkuskit.commerce.paid-order/v1');
  assert.deepEqual({ ...record, schema: undefined }, { ...paid.order, schema: undefined });
  assert.equal(record.paidAt, new Date(1000 * 1000).toISOString());
  assert.deepEqual(record.ticketIds, paid.order.ticketIds);
});

test('a failed hand-off never changes the shopper outcome and the next check retries it', async () => {
  const { store } = openStore(join(mkdtempSync(join(tmpdir(), 'handoff-')), 'db'));
  const f = fixture(store, false);
  const orders = receiver(true);
  f.execution.paidOrders = orders;
  f.setPayment('paid');
  const paid = await startCheckout(f.execution, 'cart', withSyntheticCheckoutContact(cart));
  assert.equal(paid.phase, 'paid');
  assert.equal(orders.received.length, 0);
  orders.setFail(false);
  const again = await reconcileCheckout(f.execution, 'cart', paid.attemptId);
  assert.deepEqual(again.order, paid.order);
  assert.equal(orders.received.length, 1);
  assert.equal(orders.received[0].orderId, paid.order.orderId);
});

test('unpaid attempts hand nothing to Orders', async () => {
  const { store } = openStore(join(mkdtempSync(join(tmpdir(), 'handoff-')), 'db'));
  const f = fixture(store);
  const orders = receiver();
  f.execution.paidOrders = orders;
  const open = await startCheckout(f.execution, 'cart', withSyntheticCheckoutContact(cart));
  assert.equal(open.phase, 'paying');
  assert.equal(orders.received.length, 0);
});

test('a settling caller learns whether Orders took the paid order, so it can ask again until it did', async () => {
  const { store } = openStore(join(mkdtempSync(join(tmpdir(), 'handoff-settle-')), 'db'));
  const f = fixture(store, false);
  let mode = 'throw';
  const received = [];
  f.execution.paidOrders = {
    async receive(order) {
      if (mode === 'throw') throw new Error('Orders storage offline');
      if (mode === 'conflict') return 'conflict';
      received.push(structuredClone(order));
      return 'stored';
    },
  };
  const attempt = await startCheckout(f.execution, 'cart', withSyntheticCheckoutContact(cart));
  f.setPayment('paid');
  assert.deepEqual([(await settlePayment(f.execution, 'cart', attempt.attemptId)).handoff, received.length], ['unavailable', 0]);
  mode = 'conflict';
  assert.deepEqual([(await settlePayment(f.execution, 'cart', attempt.attemptId)).handoff, received.length], ['conflict', 0]);
  mode = 'ok';
  assert.equal((await settlePayment(f.execution, 'cart', attempt.attemptId)).handoff, 'stored');
  assert.equal(received.length, 1);
  assert.equal(received[0].orderId, `order:${attempt.attemptId}`);
});

test('a payment Payments confirms after the checkout ended unpaid makes the order, marked paid after checkout ended', async () => {
  const { store } = openStore(join(mkdtempSync(join(tmpdir(), 'released-late-paid-')), 'db'));
  const f = fixture(store, false);
  const received = [];
  f.execution.paidOrders = { async receive(order) { received.push(structuredClone(order)); return 'stored'; } };
  const attempt = await startCheckout(f.execution, 'cart', withSyntheticCheckoutContact(cart));
  f.setPayment('expired-unpaid');
  const released = await reconcileCheckout(f.execution, 'cart', attempt.attemptId);
  assert.equal(released.phase, 'released');

  // The shopper's own status check never asks again about a checkout that ended.
  f.setPayment('paid');
  assert.equal((await reconcileCheckout(f.execution, 'cart', attempt.attemptId)).phase, 'released');
  assert.equal(received.length, 0);

  // While Payments cannot answer, nothing changes.
  f.setPayment('unknown');
  assert.equal((await settlePayment(f.execution, 'cart', attempt.attemptId)).attempt.phase, 'released');
  assert.equal(received.length, 0);

  // A confirmed payment makes the order from what was frozen at checkout.
  f.setPayment('paid');
  assert.equal((await settlePayment(f.execution, 'cart', attempt.attemptId)).attempt.phase, 'paid');
  assert.equal(received.length, 1);
  assert.equal(received[0].orderId, `order:${attempt.attemptId}`);
  assert.equal(received[0].paidAfterEnd, true);
  assert.deepEqual(received[0].total, attempt.payment.total);
});

// A released checkout exactly as Commerce main 1771912 (before this change) stored it.
const STORED_RELEASED = {"attempts":[{"attemptId":"stored-before-late-paid","cart":[{"catalogItemId":"one","quantity":2},{"catalogItemId":"two","quantity":1}],"contactSnapshot":{"schema":"dinkuskit.commerce.checkout-contact/v1","contact":{"email":"checkout-fixture@example.test","delivery":{"name":"Fixture Shopper","line1":"1 Example Way","city":"Testville","region":"CA","postalCode":"00000","country":"US"},"billing":{"name":"Fixture Shopper","line1":"1 Example Way","city":"Testville","region":"CA","postalCode":"00000","country":"US"}},"requirePhoneNumber":false,"revision":null},"payment":{"attemptId":"stored-before-late-paid","bindingRef":"stripe-test-binding","lines":[{"catalogItemId":"one","quantity":2,"name":"one","unitPrice":{"currency":"USD","minor":"75"}},{"catalogItemId":"two","quantity":1,"name":"two","unitPrice":{"currency":"USD","minor":"100"}}],"total":{"currency":"USD","minor":"250"},"paymentWindow":{"minSeconds":1800,"maxSeconds":1860},"paymentMethods":["card"]},"phase":"released","session":{"sessionId":"session-stored-before-late-paid","redirectUrl":"https://checkout.stripe.com/test","createdAt":1000,"expiresAt":2800},"paymentReleaseReason":"expired-unpaid"}]};

test('a checkout stored before this change that ended unpaid still loads, and a late payment makes its order', async () => {
  const { db, store } = openStore(join(mkdtempSync(join(tmpdir(), 'stored-released-')), 'db'));
  db.prepare('INSERT INTO checkout VALUES (?,?,?)').run('cart', 'before', JSON.stringify(STORED_RELEASED));
  const f = fixture(store, false);
  const stored = STORED_RELEASED.attempts[0];
  f.sessions.set(stored.attemptId, { request: { attemptId: stored.attemptId, total: stored.payment.total }, session: stored.session });
  const received = [];
  f.execution.paidOrders = { async receive(order) { received.push(structuredClone(order)); return 'stored'; } };
  f.setPayment('paid');
  assert.equal((await reconcileCheckout(f.execution, 'cart', stored.attemptId)).phase, 'released');
  assert.equal((await settlePayment(f.execution, 'cart', stored.attemptId)).attempt.phase, 'paid');
  assert.equal(received.length, 1);
  assert.equal(received[0].paidAfterEnd, true);
  assert.deepEqual(received[0].total, stored.payment.total);
  assert.deepEqual(received[0].lines.map(l => [l.catalogItemId, l.quantity]), stored.payment.lines.map(l => [l.catalogItemId, l.quantity]));
});
