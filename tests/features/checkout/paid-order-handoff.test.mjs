import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCheckoutStore,
  drainOutbox,
  reconcileCheckout,
  startCheckout,
} from '../../../dist/features/checkout/index.js';
import { createPaidOrderReceiver } from '../../../dist/features/orders/index.js';
import { ordersMemory } from '../../helpers/orders-memory.mjs';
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

/** A store whose whole cart costs nothing, with Orders' real receiver and the real background drain on the same rows. */
function freeShop() {
  const carts = ordersMemory(), orders = ordersMemory(), numbers = ordersMemory(), writes = [];
  const { compareAndSet } = carts;
  carts.compareAndSet = async (id, revision, value) => {
    const written = await compareAndSet(id, revision, value);
    if (written.applied) writes.push(structuredClone(value));
    return written;
  };
  const f = fixture(createCheckoutStore(carts), false);
  const price = minor => { for (const row of f.execution.catalog.prices.records.values()) { row.regular = { currency: 'USD', minor }; delete row.sale; } };
  price('0');
  const receiver = f.execution.paidOrders = createPaidOrderReceiver(orders, numbers);
  return { ...f, carts, orders, numbers, writes, price, receiver,
    start: retryAfter => startCheckout(f.execution, 'cart', withSyntheticCheckoutContact(cart), retryAfter),
    drain: () => drainOutbox({ storage: { checkout_carts: carts } }, receiver),
    outbox: async () => (await carts.query({ where: { outboxKey: { gt: '' } } })).items.map(({ id }) => id),
    /** Orders' storage stops answering until the returned function is called. */
    ordersDown() {
      const { get } = orders;
      orders.get = async () => { throw new Error('Orders storage offline'); };
      return () => { orders.get = get; };
    } };
}

test('an order with nothing to pay enters the outbox in the write that makes it, and leaves once Orders has it', async () => {
  const s = freeShop(), paid = await s.start();
  assert.deepEqual([paid.phase, paid.order.total.minor, paid.order.paymentId], ['paid', '0', undefined]);
  const made = s.writes.filter(({ attempts }) => attempts.some(({ order }) => order));
  assert.deepEqual(made.map(({ outboxKey }) => Boolean(outboxKey)), [true, false], 'no write holds the order before Orders has it without its place in line');
  assert.match(made[0].outboxKey, /^\d{4}-\d\d-\d\dT[\d:.]+Z cart$/);
  assert.deepEqual({ ...made[0], outboxKey: undefined }, { ...made[1], outboxKey: undefined });
  assert.equal((await s.orders.get(paid.order.orderId)).number, 1001);
  // Nothing is left for the background check, and a repeat of the start changes nothing.
  const writes = [s.carts.writes, s.orders.writes, s.numbers.writes];
  await s.drain();
  assert.deepEqual((await s.start()).order, paid.order);
  assert.deepEqual([s.carts.writes, s.orders.writes, s.numbers.writes], writes);
});

test('an order with nothing to pay that Orders could not take is kept in the outbox, and the background check hands it over once', async () => {
  const s = freeShop(), up = s.ordersDown(), paid = await s.start();
  assert.equal(paid.phase, 'paid', 'the shopper has the order either way');
  assert.deepEqual([await s.outbox(), s.orders.rows.size], [['cart'], 0]);
  // Still down: the row keeps a place in line.
  await s.drain();
  assert.deepEqual([await s.outbox(), s.orders.rows.size], [['cart'], 0]);
  up();
  await s.drain();
  const kept = await s.orders.getVersioned(paid.order.orderId);
  assert.deepEqual([await s.outbox(), s.orders.rows.size, kept.value.number, kept.value.paidOrder.total.minor], [[], 1, 1001, '0']);
  assert.deepEqual((await s.carts.get('cart')).attempts[0].order, paid.order);
  const writes = [s.carts.writes, s.numbers.writes];
  await s.drain();
  assert.deepEqual([s.carts.writes, s.numbers.writes, await s.orders.getVersioned(paid.order.orderId)], [...writes, kept]);
});

test('the shopper asking again also hands over an order with nothing to pay, and empties the outbox', async () => {
  const s = freeShop(), up = s.ordersDown(), paid = await s.start();
  up();
  assert.deepEqual((await reconcileCheckout(s.execution, 'cart', paid.attemptId)).order, paid.order);
  assert.deepEqual([await s.outbox(), s.orders.rows.size, (await s.numbers.get('next')).next], [[], 1, 1002]);
});

test('a run that stops after Orders has the order, or cannot read the cart back, never fails the shopper or makes a second order', async () => {
  for (const fault of ['clear', 'read']) {
    const s = freeShop(), { compareAndSet, getVersioned } = s.carts, holdsOrder = value => value?.attempts.some(({ order }) => order);
    if (fault === 'clear') s.carts.compareAndSet = async (id, revision, value) => {
      if (holdsOrder(value) && !value.outboxKey) throw new Error('synthetic crash');
      return compareAndSet(id, revision, value);
    };
    else s.carts.getVersioned = async id => {
      const row = await getVersioned(id);
      if (holdsOrder(row?.value)) throw new Error('synthetic crash');
      return row;
    };
    const paid = await s.start();
    Object.assign(s.carts, { compareAndSet, getVersioned });
    const kept = await s.orders.getVersioned(paid.order.orderId);
    assert.deepEqual([paid.phase, await s.outbox(), kept.value.number], ['paid', ['cart'], 1001], fault);
    await s.drain();
    assert.deepEqual([await s.outbox(), await s.orders.getVersioned(paid.order.orderId), (await s.numbers.get('next')).next], [[], kept, 1002], fault);
  }
});

test('a cart that changed while Orders took its order keeps its place in the outbox', async () => {
  const s = freeShop(), { receive } = s.receiver;
  s.receiver.receive = async (...args) => {
    const answer = await receive(...args), row = await s.carts.getVersioned('cart');
    await s.carts.compareAndSet('cart', row.revision, { ...row.value, attributes: { note: 'later' } });
    return answer;
  };
  await s.start();
  assert.deepEqual([await s.outbox(), (await s.carts.get('cart')).attributes], [['cart'], { note: 'later' }]);
  s.receiver.receive = receive;
  await s.drain();
  assert.deepEqual([await s.outbox(), (await s.carts.get('cart')).attributes, s.orders.rows.size], [[], { note: 'later' }, 1]);
});

test('an answer other than a first copy leaves the outbox to the background check', async () => {
  for (const answer of ['duplicate', 'conflict']) {
    const s = freeShop();
    s.execution.paidOrders = { receive: async () => answer };
    await s.start();
    assert.deepEqual(await s.outbox(), ['cart'], answer);
  }
});

test('handing over a late payment\'s order never drops the free order of the same cart that Orders still misses', async () => {
  const s = freeShop();
  s.price('100');
  const first = await s.start();
  s.setPayment('expired-unpaid');
  await reconcileCheckout(s.execution, 'cart', first.attemptId);
  s.price('0');
  const up = s.ordersDown(), free = await s.start(first.attemptId);
  assert.equal(free.order.total.minor, '0');
  up();
  s.setPayment('paid');
  const late = await settlePayment(s.execution, 'cart', first.attemptId);
  assert.deepEqual([late.handoff, [...s.orders.rows.keys()], await s.outbox()], ['stored', [late.attempt.order.orderId], ['cart']]);
  await s.drain();
  assert.deepEqual([[...s.orders.rows.keys()].sort(), await s.outbox()], [[late.attempt.order.orderId, free.order.orderId].sort(), []]);
});

test('without an Orders receiver nothing waits in the outbox', async () => {
  const s = freeShop();
  delete s.execution.paidOrders;
  assert.equal((await s.start()).phase, 'paid');
  assert.deepEqual(await s.outbox(), []);
});
