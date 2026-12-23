// What an order's money adds up to, and the financial-event door under contention, in memory.
// tests/integration/settlement.test.mjs runs the same door in workerd on EmDash's real storage.
import assert from 'node:assert/strict';
import test from 'node:test';

import { applyFinancialEvent, drainOutbox, financialSummary } from '../../../dist/features/checkout/index.js';
import { courierOutbox, createPaidOrderReceiver } from '../../../dist/features/orders/index.js';
import { metered, RUN_CALLS } from '../../../dist/shared/metered.js';
import { ordersMemory } from '../../helpers/orders-memory.mjs';
import { signedEvent } from './registry-runtime.mjs';

const RING = JSON.stringify({ activeKid: 'v1', keys: { v1: Buffer.from(new Uint8Array(32).fill(0x42)).toString('hex') } });
const effect = (operationType, providerOpId, amountMinor = 2500, extra = {}) => ({ operationType, providerOpId, amountMinor, ...extra });
const money = (...effects) => { const { state, captured, refunded, lost, review } = financialSummary(effects); return [state, captured, refunded, lost, review.join()]; };

test('the same operations add up to the same money in all 5,040 orders of arrival', () => {
  const mixed = [effect('capture', 'pi_1'), effect('partial_refund', 're_1', 500), effect('full_refund', 're_2', 2000), effect('void', 'vo_1'),
    effect('dispute_opened', 'dp_1'), effect('dispute_won', 'dp_1'), effect('dispute_lost', 'dp_2', 1000)];
  const ends = new Set();
  let count = 0;
  const visit = (chosen, rest) => {
    if (!rest.length) { count++; ends.add(JSON.stringify(financialSummary(chosen))); }
    rest.forEach((each, index) => visit([...chosen, each], rest.toSpliced(index, 1)));
  };
  visit([], mixed);
  assert.deepEqual([count, ends.size], [5040, 1]);
});

test('each operation moves the money the way a provider means it', () => {
  const [authorization, capture, half, full, voided, opened, won, lost] = [effect('authorization', 'pi_1'), effect('capture', 'pi_1'), effect('partial_refund', 're_1', 1000), effect('full_refund', 're_2'),
    effect('void', 'vo_1'), effect('dispute_opened', 'dp_1'), effect('dispute_won', 'dp_1'), effect('dispute_lost', 'dp_1')];
  for (const [effects, expected] of [
    [[], ['pending', 0, 0, 0, '']],
    [[authorization], ['authorized', 0, 0, 0, '']],
    [[authorization, voided], ['voided', 0, 0, 0, '']],
    [[authorization, capture], ['paid', 2500, 0, 0, '']],
    [[capture, half], ['partially_refunded', 2500, 1000, 0, '']],
    [[capture, half, effect('partial_refund', 're_3', 1500)], ['refunded', 2500, 2500, 0, '']],
    [[capture, half, effect('full_refund', 're_2', 1500)], ['refunded', 2500, 2500, 0, '']],
    [[capture, full], ['refunded', 2500, 2500, 0, '']],
    [[full], ['pending', 0, 0, 0, 'REFUND_BEFORE_CAPTURE']],
    // Authorize.net gives back a payment that has not settled by voiding it.
    [[capture, voided], ['voided', 2500, 2500, 0, '']],
    // It may have been the authorization that was voided, so the payment is not written off.
    [[authorization, capture, voided], ['paid', 2500, 0, 0, 'VOID_AND_CAPTURE']],
    [[capture, opened], ['disputed', 2500, 0, 0, '']],
    [[capture, opened, won], ['paid', 2500, 0, 0, '']],
    [[capture, half, opened, won], ['partially_refunded', 2500, 1000, 0, '']],
    [[capture, opened, lost], ['dispute_lost', 2500, 0, 2500, '']],
    [[capture, opened, won, effect('dispute_opened', 'dp_2')], ['disputed', 2500, 0, 0, '']],
    // Closing one dispute never closes another.
    [[capture, opened, effect('dispute_won', 'dp_2')], ['disputed', 2500, 0, 0, 'DISPUTE_MISMATCH']],
    [[capture, opened, won, lost], ['dispute_lost', 2500, 0, 2500, 'DISPUTE_MISMATCH']],
    [[capture, effect('capture', 'pi_2')], ['paid', 5000, 0, 0, 'EXCESS_CAPTURE']],
    [[capture, effect('capture', 'pi_2'), full], ['partially_refunded', 5000, 2500, 0, 'EXCESS_CAPTURE,REFUND_MISMATCH']],
    [[capture, full, half], ['refunded', 2500, 2500, 0, 'OVER_REFUND']],
    [[capture, effect('full_refund', 're_2', 2000)], ['partially_refunded', 2500, 2000, 0, 'REFUND_MISMATCH']],
    // One refund told with two amounts gives back only what is sure.
    [[capture, half, effect('partial_refund', 're_1', 2500)], ['partially_refunded', 2500, 1000, 0, 'CONFLICTING_REPLAY']],
    // What does not match the lock is kept and never counted.
    [[effect('capture', 'pi_1', 1, { review: 'AMOUNT_MISMATCH' })], ['pending', 0, 0, 0, 'AMOUNT_MISMATCH']],
  ]) assert.deepEqual(money(...effects), expected, JSON.stringify(effects.map(each => each.operationType)));
});

/** One cart locked for $25.00 and waiting for payment, with every storage and settings call counted. */
async function shop() {
  let calls = 0;
  const storage = Object.fromEntries(['checkout_carts', 'checkout_payment_associations', 'orders', 'order_numbers'].map(name => [name, ordersMemory()]));
  const usd = minor => ({ currency: 'USD', minor }), bindingRef = 'stripe:test:acct_1:https://shop.example.test';
  await storage.checkout_carts.compareAndSet('cart', null, { attempts: [{ attemptId: 'a1', phase: 'paying', cart: [], payment: { attemptId: 'a1', bindingRef, total: usd('2500'),
    lines: [{ catalogItemId: 'hat', quantity: 1, name: 'Hat', unitPrice: usd('2500') }] } }] });
  await storage.checkout_payment_associations.compareAndSet('a1', null, { recordKind: 'checkout-payment-association', attemptId: 'a1', cartId: 'cart', bindingRef });
  const counted = rows => new Proxy(rows, { get: (_, name) => typeof rows[name] === 'function' ? (...args) => { calls++; return rows[name](...args); } : rows[name] });
  const ctx = { storage: new Proxy({}, { get: (_, name) => counted(storage[name]) }), settings: counted({ get: async () => RING }), log: { warn() {} } };
  const send = async (operationType, providerOpId, amountMinor = 2500) => {
    calls = 0;
    const run = metered(ctx, RUN_CALLS - 2);
    return applyFinancialEvent(run, signedEvent({ amountMinor, currency: 'USD', lockVersion: 1, merchantAccountId: 'acct_1', mode: 'test', operationType,
      orderId: 'order:a1', provider: 'stripe', providerOpId, storeId: 'https://shop.example.test' }, { ring: RING }), createPaidOrderReceiver(run.storage.orders, run.storage.order_numbers));
  };
  const drain = () => { calls = 0; const run = metered(ctx); return drainOutbox(run, createPaidOrderReceiver(run.storage.orders, run.storage.order_numbers)); };
  return { storage, send, drain, calls: () => calls };
}
const never = async () => ({ applied: false });

test('the call meter counts every call on a frozen context too, keeps the rest of it, and stops at its limit', async () => {
  let made = 0;
  const rows = Object.freeze({ get: async id => { made++; return id; }, name: 'rows' });
  const run = metered(Object.freeze({ storage: Object.freeze({ rows }), settings: rows, site: { url: 'https://shop.example.test' } }), 2);
  assert.deepEqual([await run.storage.rows.get('a'), await run.settings.get('b'), run.storage.rows.name, run.storage.none, run.content, run.site.url], ['a', 'b', 'rows', undefined, undefined, 'https://shop.example.test']);
  assert.throws(() => run.storage.rows.get('c'), /Out of calls/);
  assert.equal(made, 2);
});

test('a cart that is always busy is given up after five tries, inside the budget, and nothing is recorded', async () => {
  const s = await shop(), { compareAndSet } = s.storage.checkout_carts;
  let tries = 0;
  s.storage.checkout_carts.compareAndSet = async () => { tries++; return never(); };
  await assert.rejects(s.send('capture', 'pi_1'), error => error.code === 'BUSY' && error.status === 503);
  assert.equal(tries, 5);
  assert.ok(s.calls() <= RUN_CALLS - 2, String(s.calls()));
  s.storage.checkout_carts.compareAndSet = compareAndSet;
  assert.equal((await s.send('capture', 'pi_1')).result, 'applied');
});

test('the worst run stops at its budget with the money recorded, and the background check finishes it', async () => {
  const s = await shop(), carts = s.storage.checkout_carts, { compareAndSet } = carts, numbers = s.storage.order_numbers.compareAndSet;
  // Four lost races for the cart, then an order-number counter that never comes free.
  let lost = 4;
  carts.compareAndSet = (...args) => lost-- > 0 ? never() : compareAndSet(...args);
  s.storage.order_numbers.compareAndSet = never;
  assert.equal((await s.send('capture', 'pi_1')).result, 'applied');
  assert.equal(s.calls(), RUN_CALLS - 2);
  assert.ok((await carts.get('cart')).outboxKey);
  assert.equal(s.storage.orders.rows.size, 0);
  s.storage.order_numbers.compareAndSet = numbers;
  await s.drain();
  assert.ok(s.calls() <= RUN_CALLS);
  assert.deepEqual([(await carts.get('cart')).outboxKey, (await s.storage.orders.get('order:a1')).number], [undefined, 1001]);
  assert.match((await carts.get('cart')).attempts[0].order.paidAt, /Z$/);
});

test('an older word on an order\'s money never replaces a newer one, and a copy that differs is flagged, not replaced', async () => {
  const s = await shop();
  await s.send('capture', 'pi_1');
  const receiver = createPaidOrderReceiver(s.storage.orders, s.storage.order_numbers), kept = await s.storage.orders.getVersioned('order:a1');
  await s.send('partial_refund', 're_1', 1000);
  await receiver.finance('order:a1', kept.value.finance);
  const now = await s.storage.orders.getVersioned('order:a1');
  assert.deepEqual([now.value.finance.seq, now.value.finance.refunded, now.value.revision], [2, 1000, 1]);
  const first = { ...now.value.paidOrder, paidAt: '2026-01-01T00:00:00.000Z' };
  await s.storage.orders.compareAndSet('order:a1', now.revision, { ...now.value, paidOrder: first });
  await s.send('partial_refund', 're_2', 500);
  const { paidOrder, finance } = await s.storage.orders.get('order:a1');
  assert.deepEqual([paidOrder, finance.refunded, finance.review], [first, 1500, ['ORDER_CONFLICT']]);
  assert.equal((await s.storage.checkout_carts.get('cart')).outboxKey, undefined);
});

test('the courier\'s order.refunded news carries the total given back, once per new total', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-22T10:00:00Z') });
  const s = await shop(), news = async after => (await courierOutbox({ input: { courier: 1, op: 'since', topic: 'order.refunded', after, limit: 50 } }, { storage: s.storage }));
  await s.send('capture', 'pi_1');
  t.mock.timers.tick(61_000);
  assert.deepEqual((await news(null)).items, [], 'a payment is no refund');
  await s.send('partial_refund', 're_1', 1000);
  await s.send('partial_refund', 're_1', 1000);
  assert.deepEqual((await news(null)).items, [], 'nothing is news in its first minute');
  t.mock.timers.tick(61_000);
  const first = await news(null);
  assert.deepEqual(first.items, [{ id: 'order:a1:refunded:1000', at: '2026-12-22T10:01:01.000Z', data: { orderId: 'order:a1', number: 1001, test: true, email: null, name: null,
    refunded: { currency: 'USD', minor: '1000' }, total: { currency: 'USD', minor: '2500' }, lines: [{ catalogItemId: 'hat', name: 'Hat', options: '', quantity: 1 }] } }]);
  await s.send('dispute_opened', 'dp_1');
  t.mock.timers.tick(61_000);
  assert.deepEqual((await news(first.next)).items, [], 'a dispute is no refund');
  await s.send('full_refund', 're_2', 1500);
  t.mock.timers.tick(61_000);
  assert.deepEqual((await news(first.next)).items.map(item => [item.id, item.data.refunded.minor]), [['order:a1:refunded:2500', '2500']]);
});

test('an authorization that arrives last undoes a void it may have been for: the order names its capture and no refund is news', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-22T10:00:00Z') });
  const news = async s => { t.mock.timers.tick(61_000); return (await courierOutbox({ input: { courier: 1, op: 'since', topic: 'order.refunded', after: null, limit: 50 } }, { storage: s.storage })).items; };
  for (const events of [['void', 'capture', 'authorization'], ['capture', 'void', 'authorization'], ['authorization', 'void', 'capture']]) {
    const s = await shop();
    let answer;
    for (const type of events) answer = await s.send(type, 'id_' + type);
    assert.deepEqual([answer.state, answer.refunded, answer.review], ['paid', 0, ['VOID_AND_CAPTURE']]);
    assert.equal((await s.storage.orders.get('order:a1')).paidOrder.paymentId, 'id_capture', events.join());
    assert.deepEqual(await news(s), [], events.join());
  }
});
