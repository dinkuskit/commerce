// Money, end to end: the compiled Registry backend in workerd on EmDash's real storage bridge. Every payment operation
// is signed the way Payments signs it and goes through the real checkout/financial-event door; nothing here settles an
// order any other way (docs/contracts/host-seam.md).
import assert from 'node:assert/strict';
import test from 'node:test';
import { PluginStorageRepository } from 'emdash';
import { COMMERCE_CHECKOUT_WAKES_TASK } from '../../dist/features/checkout/index.js';
import { syntheticDelivery } from '../features/checkout/fixture.mjs';
import { ADDONS_DOOR, HOST_BINDING, KEY_RING, MONEY_DOOR, SESSION_DOOR, SITE, operation, runtimeFixture, signedEvent } from '../features/checkout/registry-runtime.mjs';

const contact = { email: 'shopper@example.test', billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' } };
const TOTAL = 250;
const CART = 'checkout/guest/cart';

async function store(t, options) {
  const state = await runtimeFixture(options);
  t.after(() => state.close());
  /** A checkout locked as the store's own code locks it. `session` opens and attaches its payment page too. */
  const lock = async ({ session = false } = {}) => {
    const key = (await state.call('checkout/guest/prepare')).capability.capability;
    assert.equal((await state.call(CART, { lines: [{ catalogItemId: 'hat', quantity: 1 }], version: null }, key)).ok, true);
    const { lock: locked, ...rest } = await state.call(ADDONS_DOOR, { contact }, key);
    assert.ok(locked, JSON.stringify(rest));
    if (session) assert.equal((await state.invoke(ADDONS_DOOR, {}, key)).checkout.state, 'pending');
    return { ...locked, key };
  };
  const orders = async () => (await state.collections.orders.query({ limit: 100 })).items.map(item => item.data);
  const cartOf = async ({ orderId }) => {
    const { cartId } = await state.collections.checkout_payment_associations.get(orderId.slice(6));
    return { id: cartId, record: await state.collections.checkout_carts.get(cartId) };
  };
  const attemptOf = async locked => (await cartOf(locked)).record.attempts.find(attempt => 'order:' + attempt.attemptId === locked.orderId);
  const cron = () => state.plugin.invokeHook('cron', { name: COMMERCE_CHECKOUT_WAKES_TASK, scheduledAt: new Date().toISOString() });
  const outbox = async () => (await state.collections.checkout_carts.query({ where: { outboxKey: { gt: '' } } })).items.map(item => item.id);
  return { ...state, lock, orders, cartOf, attemptOf, cron, outbox };
}
const tally = results => results.reduce((all, { result }) => ({ ...all, [result]: (all[result] ?? 0) + 1 }), {});
/** Makes every read and write of these collections fail, as a run that died before reaching them. */
function broken(t, ...names) {
  const proto = PluginStorageRepository.prototype;
  const mocks = ['get', 'getVersioned', 'compareAndSet'].map(method => {
    const real = proto[method];
    return t.mock.method(proto, method, function (...args) {
      if (names.includes(this.collection)) throw new Error('synthetic crash');
      return real.apply(this, args);
    });
  });
  return () => mocks.forEach(mock => mock.mock.restore());
}

test('20 identical captures at once: one applied, 19 duplicates, exactly one order', async t => {
  const state = await store(t), locked = await state.lock({ session: true });
  const answers = await Promise.all(Array.from({ length: 20 }, () => state.pay(locked, 'capture', 'pi_1')));
  assert.deepEqual(tally(answers), { applied: 1, duplicate: 19 });
  for (const answer of answers) assert.deepEqual({ ...answer, result: 'x' }, { orderId: locked.orderId, result: 'x', state: 'paid', captured: TOTAL, refunded: 0, lost: 0, review: [] });
  const [order, ...others] = await state.orders();
  assert.equal(others.length, 0);
  assert.deepEqual([order.paidOrder.orderId, order.paidOrder.paymentId, order.paidOrder.mode, order.finance.state], [locked.orderId, 'pi_1', 'test', 'paid']);
  assert.ok(order.number >= 1001 && order.paidKey);
  // The shopper sees the receipt, and the checkout was never paid by anything but this door.
  assert.equal((await state.call(CART, {}, locked.key)).checkout.state, 'paid');
  await state.cron();
  assert.deepEqual(await state.outbox(), []);
  assert.equal((await state.orders()).length, 1);
});

test('an event that is altered, signed by another key or for another purpose, or sent by a person writes nothing', async t => {
  const state = await store(t), locked = await state.lock({ session: true });
  const evidence = operation(locked, 'capture', 'pi_1'), good = signedEvent(evidence), before = state.rows();
  const altered = { amountMinor: 1, currency: 'CAD', mode: 'live', merchantAccountId: 'acct_other', lockVersion: 2, orderId: 'order:other', storeId: 'store_other',
    operationType: 'full_refund', provider: 'authorize_net', providerOpId: 'pi_2' };
  assert.deepEqual(Object.keys(altered).sort(), Object.keys(evidence).sort(), 'every signed field is tried');
  const bad = Object.entries(altered).map(([field, value]) => [field, { ...good, evidence: { ...evidence, [field]: value } }]);
  bad.push(['wrong key', signedEvent(evidence, { key: '42'.repeat(32) })], ['another purpose', signedEvent(evidence, { purpose: 'dinkuskit.checkout_session.v1' })],
    ['unknown key id', signedEvent(evidence, { kid: 'v9', key: JSON.parse(KEY_RING).keys.v1 })], ['key id from the prototype', signedEvent(evidence, { kid: 'constructor', key: JSON.parse(KEY_RING).keys.v1 })],
    ['an authorization sent as a capture', { evidence, proof: signedEvent({ ...evidence, operationType: 'authorization' }).proof }],
    ['an extra signed field', signedEvent({ ...evidence, note: 'x' })], ['an extra field beside the proof', { ...good, force: true }],
    ['no proof', { evidence }], ['no evidence', { proof: good.proof }], ['nothing', {}], ['a list', []]);
  for (const [name, input] of bad) await assert.rejects(state.door(MONEY_DOOR, input), /BAD_PROOF/, name);
  // A real proof does not help anyone signed in.
  for (const role of [10, 40, 50]) await assert.rejects(state.door(MONEY_DOOR, good, { id: 'someone', role }), /STORE_ONLY/);
  await assert.rejects(state.door(MONEY_DOOR, signedEvent({ ...evidence, orderId: 'order:unknown' })), /LOCK_NOT_FOUND/);
  assert.deepEqual(state.rows(), before);
  // Without a usable key ring nothing can be proven.
  await state.settings.set('host_proof_key', 'not a ring');
  await assert.rejects(state.door(MONEY_DOOR, good), /BAD_PROOF/);
  assert.deepEqual(state.rows(), before);
  // Over HTTP too, EmDash lets nobody reach it without a session, and this door is private and POST only.
  assert.deepEqual(state.manifest.routes.find(route => route.name === MONEY_DOOR), { name: MONEY_DOOR, methods: ['POST'], public: false, permission: 'plugins:manage' });
});

test('an older key still in the ring proves an event signed before the change of key', async t => {
  const ring = JSON.stringify({ activeKid: 'v2', keys: { ...JSON.parse(KEY_RING).keys, v2: '42'.repeat(32) } });
  const state = await store(t, { keyRing: ring }), locked = await state.lock({ session: true });
  assert.equal((await state.pay(locked, 'capture', 'pi_1', TOTAL, {}, { ring, kid: 'v1' })).state, 'paid');
  assert.equal((await state.pay(locked, 'partial_refund', 're_1', 50, {}, { ring })).state, 'partially_refunded');
});

test('a proven event that does not match the lock goes to payment review and never pays', async t => {
  const state = await store(t);
  const wrong = { amountMinor: [TOTAL - 1, 'AMOUNT_MISMATCH'], currency: ['CAD', 'CURRENCY_MISMATCH'], mode: ['live', 'MODE_MISMATCH'], merchantAccountId: ['acct_other', 'MERCHANT_MISMATCH'],
    provider: ['authorize_net', 'MERCHANT_MISMATCH'], lockVersion: [2, 'LOCK_MISMATCH'], storeId: ['store_other', 'STORE_MISMATCH'] };
  for (const [field, [value, code]] of Object.entries(wrong)) {
    const locked = await state.lock({ session: true });
    const answer = await state.pay(locked, 'capture', 'pi_1', TOTAL, { [field]: value });
    assert.deepEqual([answer.result, answer.state, answer.captured, answer.review], ['review', 'pending', 0, [code]], field);
    const attempt = await state.attemptOf(locked);
    assert.deepEqual([attempt.phase, attempt.order, Object.values(attempt.finance.effects)[0].review], ['paying', undefined, code]);
    assert.equal((await state.call(CART, {}, locked.key)).checkout.state, 'pending');
    assert.equal((await state.pay(locked, 'capture', 'pi_1', TOTAL, { [field]: value })).result, 'duplicate');
  }
  assert.equal((await state.orders()).length, 0);
  assert.deepEqual(await state.outbox(), [], 'Orders has nothing to hear of');
  // The right capture still pays, whichever came first, and the owner sees that something else was sent.
  const locked = await state.lock({ session: true });
  await state.pay(locked, 'capture', 'pi_1', TOTAL, { currency: 'CAD' });
  const answer = await state.pay(locked, 'capture', 'pi_1');
  assert.deepEqual([answer.result, answer.state, answer.review], ['review', 'paid', ['CURRENCY_MISMATCH']]);
  assert.deepEqual((await state.orders()).map(order => [order.paidOrder.orderId, order.finance.review]), [[locked.orderId, ['CURRENCY_MISMATCH']]]);
});

test('two paid checkouts of one cart make one order; the second is reviewed until its money goes back', async t => {
  const state = await store(t);
  for (const late of [false, true]) {
    const first = await state.lock({ session: true });
    const { session } = await state.attemptOf(first);
    assert.equal((await state.door(SESSION_DOOR, { orderId: first.orderId, lockVersion: 1, outcome: 'expired-unpaid', session })).phase, 'released');
    const { lock } = await state.call(ADDONS_DOOR, { contact }, first.key), second = { ...lock, key: first.key };
    assert.equal(second.lockVersion, 2);
    const [winner, loser] = late ? [first, second] : [second, first], known = (await state.orders()).length;
    // At the same moment or one after the other, one of them is the order.
    assert.equal((await state.pay(winner, 'capture', 'pi_winner')).result, 'applied');
    const extra = await state.pay(loser, 'capture', 'pi_loser');
    assert.deepEqual([extra.result, extra.captured, extra.review], ['review', TOTAL, ['SECOND_PAYMENT']]);
    assert.equal((await state.attemptOf(loser)).order, undefined);
    assert.notEqual((await state.attemptOf(loser)).phase, 'paid');
    const order = () => state.collections.orders.get(winner.orderId);
    assert.equal((await state.orders()).length, known + 1);
    assert.equal(await state.collections.orders.get(loser.orderId), null);
    assert.equal(Boolean((await order()).paidOrder.paidAfterEnd), late, 'a checkout paid after it ended says so');
    // The owner sees it on the order that exists, and it goes away once the second payment is given back.
    assert.deepEqual([(await order()).finance.state, (await order()).finance.review], ['paid', ['SECOND_PAYMENT']]);
    const page = JSON.stringify(await state.plugin.invokeRoute('admin', { type: 'block_action', action_id: 'orders.open:' + encodeURIComponent(winner.orderId) },
      { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/admin`, method: 'POST', user: { id: 'owner', role: 50 }, ui: { surface: 'admin-page' } }));
    assert.match(page, /Check this payment.*second payment/);
    assert.deepEqual([(await state.pay(loser, 'full_refund', 're_loser')).review, (await order()).finance.review, (await order()).finance.state], [[], [], 'paid']);
  }
  // Truly at once: whoever wins, one order.
  const first = await state.lock({ session: true }), { session } = await state.attemptOf(first);
  await state.door(SESSION_DOOR, { orderId: first.orderId, lockVersion: 1, outcome: 'expired-unpaid', session });
  const second = (await state.call(ADDONS_DOOR, { contact }, first.key)).lock, known = (await state.orders()).length;
  const both = await Promise.all([state.pay(first, 'capture', 'pi_a'), state.pay(second, 'capture', 'pi_b')]);
  assert.deepEqual(tally(both), { applied: 1, review: 1 });
  await state.cron();
  assert.equal((await state.orders()).length, known + 1);
});

/** Every order of these, or only `some` of them picked evenly. */
function arrivals(list) {
  return list.length < 2 ? [list] : list.flatMap((each, index) => arrivals([...list.slice(0, index), ...list.slice(index + 1)]).map(rest => [each, ...rest]));
}
const MIXED = [['capture', 'pi_1', TOTAL], ['partial_refund', 're_1', 100], ['full_refund', 're_2', 150], ['void', 'vo_1', TOTAL],
  ['dispute_opened', 'dp_1', TOTAL], ['dispute_won', 'dp_1', TOTAL], ['dispute_lost', 'dp_2', TOTAL]];

test('operations arriving in any order end in the same money, and an order is made only if money was held', async t => {
  const state = await store(t);
  const every = arrivals(MIXED);
  assert.equal(every.length, 5040);
  // All 5,040 orders of the seven are proven on the same function in tests/features/checkout/financial.test.mjs; workerd runs 42 of
  // them, spread over which comes first and second, and all 24 orders of the four an owner meets most.
  const runs = [...Array.from({ length: 42 }, (_, index) => every[index * 120 + index * 7 % 120]),
    ...arrivals([MIXED[0], ['full_refund', 're_1', TOTAL], ['dispute_opened', 'dp_1', TOTAL], ['dispute_won', 'dp_1', TOTAL]])];
  const ends = new Map();
  for (const events of runs) {
    const locked = await state.lock({ session: true });
    let answer;
    for (const event of events) answer = await state.pay(locked, ...event);
    const { finance, phase, order } = await state.attemptOf(locked), { effects, ...money } = finance;
    assert.equal(Object.keys(effects).length, events.length);
    const { orderId, result, ...told } = answer;
    assert.deepEqual(told, money);
    const kind = events.length;
    if (!ends.has(kind)) ends.set(kind, { money, effects });
    assert.deepEqual({ money, effects: Object.values(effects).map(({ orderId: _, ...effect }) => effect).sort((a, b) => a.operationType < b.operationType ? -1 : 1) },
      { money: ends.get(kind).money, effects: Object.values(ends.get(kind).effects).map(({ orderId: _, ...effect }) => effect).sort((a, b) => a.operationType < b.operationType ? -1 : 1) }, JSON.stringify(events));
    // Money was held at the capture only if less than all of it had gone back or been lost before.
    const before = events.slice(0, events.findIndex(([type]) => type === 'capture'));
    const gone = before.reduce((sum, [type, , amount]) => /refund|void|lost/.test(type) ? sum + amount : sum, 0), held = gone < TOTAL;
    const kept = await state.collections.orders.get(locked.orderId);
    assert.deepEqual([Boolean(order), Boolean(kept), phase], held ? [true, true, 'paid'] : [false, false, 'released'], JSON.stringify(events));
    if (kept) assert.deepEqual({ ...kept.finance, seq: 0 }, { ...money, seq: 0 });
  }
  assert.deepEqual([...ends.values()].map(({ money }) => [money.state, money.captured, money.refunded, money.lost]), [['dispute_lost', 250, 250, 250], ['refunded', 250, 250, 0]]);
  assert.deepEqual(await state.outbox(), []);
});

test('a full refund that arrives before its capture makes no order and frees the cart', async t => {
  const state = await store(t), locked = await state.lock({ session: true });
  const early = await state.pay(locked, 'full_refund', 're_1');
  assert.deepEqual([early.result, early.state, early.review], ['review', 'pending', ['REFUND_BEFORE_CAPTURE']]);
  const late = await state.pay(locked, 'capture', 'pi_1');
  assert.deepEqual([late.result, late.state, late.review], ['applied', 'refunded', []]);
  assert.equal((await state.orders()).length, 0);
  const read = await state.call(CART, {}, locked.key);
  assert.deepEqual([read.checkout.state, read.cart.lines.length], ['released-retry', 1]);
  assert.equal((await state.call(ADDONS_DOOR, { contact }, locked.key)).lock.lockVersion, 2);
});

test('a run that dies after the money is recorded and before Orders hears: the next minute makes the order, and the one after changes nothing', async t => {
  const state = await store(t);
  const stop = broken(t, 'orders', 'order_numbers'), locked = [];
  for (let index = 0; index < 3; index++) {
    locked.push(await state.lock({ session: true }));
    // The money is safe, so the store's code is told so and Payments may forget the event.
    assert.deepEqual([(await state.pay(locked[index], 'capture', 'pi_' + index)).result, (await state.attemptOf(locked[index])).phase], ['applied', 'paid']);
  }
  stop();
  assert.equal((await state.orders()).length, 0);
  assert.equal((await state.outbox()).length, 3);
  // At most two a minute, oldest first.
  await state.cron();
  assert.deepEqual((await state.orders()).map(order => order.paidOrder.orderId).sort(), locked.slice(0, 2).map(lock => lock.orderId).sort());
  await state.cron();
  const orders = await state.orders();
  assert.deepEqual([orders.length, orders.map(order => order.number).sort(), await state.outbox()], [3, [1001, 1002, 1003], []]);
  const settled = state.rows();
  await state.cron();
  assert.deepEqual(state.rows(), settled);

  // Orders has the order, and the run died before the row left the line: nothing is made twice.
  const real = PluginStorageRepository.prototype.compareAndSet;
  const lost = t.mock.method(PluginStorageRepository.prototype, 'compareAndSet', function (id, revision, value) {
    if (this.collection === 'checkout_carts' && value.attempts?.some(attempt => attempt.order) && !value.outboxKey) throw new Error('synthetic crash');
    return real.call(this, id, revision, value);
  });
  const next = await state.lock({ session: true });
  assert.equal((await state.pay(next, 'capture', 'pi_next')).result, 'applied');
  lost.mock.restore();
  const kept = await state.collections.orders.getVersioned(next.orderId);
  assert.equal((await state.outbox()).length, 1);
  // A repeat of the event brings Orders up to date without waiting for the minute.
  assert.equal((await state.pay(next, 'capture', 'pi_next')).result, 'duplicate');
  assert.deepEqual([await state.collections.orders.getVersioned(next.orderId), await state.outbox()], [kept, []]);

  // A refund Orders missed arrives the same way.
  const heal = broken(t, 'orders');
  assert.equal((await state.pay(next, 'partial_refund', 're_1', 100)).state, 'partially_refunded');
  heal();
  assert.equal((await state.collections.orders.get(next.orderId)).finance.state, 'paid');
  await state.cron();
  assert.deepEqual([(await state.collections.orders.get(next.orderId)).finance.refunded, (await state.orders()).length], [100, 4]);
});

test('a row Orders cannot take goes to the back of the line and holds nobody up', async t => {
  const state = await store(t), stop = broken(t, 'orders'), locked = [];
  for (let index = 0; index < 4; index++) await state.pay(locked[index] = await state.lock({ session: true }), 'capture', 'pi_1');
  stop();
  for (const bad of locked.slice(0, 2)) {
    const { id, record } = await state.cartOf(bad);
    record.attempts[0].order.lines = [];
    await state.collections.checkout_carts.put(id, record);
  }
  await state.cron();
  assert.equal((await state.orders()).length, 0);
  await state.cron();
  assert.deepEqual((await state.orders()).map(order => order.paidOrder.orderId).sort(), locked.slice(2).map(lock => lock.orderId).sort());
  assert.equal((await state.outbox()).length, 2, 'the two are kept, never dropped');
});

test('the 30-day cleanup never deletes a cart with money on it, so a late capture, refund or dispute finds its order', async t => {
  const state = await store(t), past = String(Math.floor(Date.now() / 1000) - 60);
  const expire = async locked => { const { id, record } = await state.cartOf(locked); await state.collections.checkout_carts.put(id, { ...record, cartExpires: past }); return id; };
  const release = async locked => state.door(SESSION_DOOR, { orderId: locked.orderId, lockVersion: 1, outcome: 'expired-unpaid', session: (await state.attemptOf(locked)).session });
  const [plain, authorized, refunded, paid] = [await state.lock({ session: true }), await state.lock({ session: true }), await state.lock({ session: true }), await state.lock({ session: true })];
  await state.pay(authorized, 'authorization', 'pi_1');
  await state.pay(refunded, 'full_refund', 're_1');
  await state.pay(refunded, 'capture', 'pi_1');
  for (const locked of [plain, authorized]) assert.equal((await release(locked)).phase, 'released');
  // The paid one is still waiting for Orders when the cleanup reaches it.
  const stop = broken(t, 'orders');
  await state.pay(paid, 'capture', 'pi_1');
  const gone = await expire(plain), ids = [await expire(authorized), await expire(refunded), await expire(paid)];
  await state.cron();
  await state.cron();
  stop();
  assert.equal(await state.collections.checkout_carts.get(gone), null, 'a released checkout nobody paid still goes');
  for (const id of ids) {
    const record = await state.collections.checkout_carts.get(id);
    assert.deepEqual([record.cart, record.cartExpires, Object.keys(record.attempts[0].finance.effects).length > 0], [undefined, undefined, true]);
  }
  assert.deepEqual(await state.outbox(), [ids[2]], 'its place in the line survives the cleanup');
  await state.cron();
  assert.deepEqual((await state.orders()).map(order => order.paidOrder.orderId), [paid.orderId]);
  const late = await state.pay(authorized, 'capture', 'pi_1');
  assert.deepEqual([late.result, late.state], ['applied', 'paid']);
  assert.equal((await state.collections.orders.get(authorized.orderId)).paidOrder.paidAfterEnd, true);
  assert.equal((await state.pay(refunded, 'dispute_opened', 'dp_1')).state, 'disputed');
  assert.equal((await state.pay(paid, 'full_refund', 're_1')).state, 'refunded');
});

test('refunds and disputes reach the Orders page and Ship: a reversed order waits for no label, a won dispute puts it back', async t => {
  const state = await store(t);
  await state.collections.catalog_items.put('hat', { ...await state.collections.catalog_items.get('hat'), fulfillment: 'physical' });
  await state.settings.set('merchantStoreSettings', { recordKind: 'merchant-store-settings', storeCountry: 'US', sellingCountries: ['US'], shippingCountries: ['US'], requirePhoneNumber: false });
  contact.delivery = syntheticDelivery;
  t.after(() => { delete contact.delivery; });
  const locked = await state.lock({ session: true }), waiting = async () => (await state.door('fulfillment', { op: 'pending' })).orders.map(order => order.orderId);
  const page = async () => JSON.stringify(await state.plugin.invokeRoute('admin', { type: 'block_action', action_id: 'orders.open:' + encodeURIComponent(locked.orderId) },
    { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/admin`, method: 'POST', user: { id: 'owner', role: 50 }, ui: { surface: 'admin-page' } }));
  await state.pay(locked, 'capture', 'pi_1');
  assert.deepEqual(await waiting(), [locked.orderId]);
  assert.doesNotMatch(await page(), /Refunded|Check this payment/);
  await state.pay(locked, 'partial_refund', 're_1', 100);
  assert.deepEqual([await waiting(), (await state.collections.orders.get(locked.orderId)).revision], [[locked.orderId], 1], 'a partial refund still ships with no revision bump');
  assert.match(await page(), /1 item ready to ship.*Partially refunded.*Refunded.*−\$1\.00/);
  await state.pay(locked, 'dispute_opened', 'dp_1');
  assert.deepEqual([await waiting(), (await state.collections.orders.get(locked.orderId)).revision], [[], 2]);
  assert.match(await page(), /1 item · Payment disputed.*Disputed/);
  assert.doesNotMatch(await page(), /Complete order/);
  await state.pay(locked, 'dispute_won', 'dp_1');
  assert.deepEqual([await waiting(), (await state.collections.orders.get(locked.orderId)).revision], [[locked.orderId], 3]);
  assert.match(await page(), /1 item ready to ship/);
  await state.pay(locked, 'full_refund', 're_2', 150);
  assert.deepEqual([await waiting(), (await state.collections.orders.get(locked.orderId)).revision], [[], 4]);
  assert.match(await page(), /1 item · Payment refunded.*−\$2\.50/);
});

test('an order first seen by a cart read or an owner before the outbox drains still carries its refund', async t => {
  const state = await store(t), locked = [await state.lock({ session: true }), await state.lock({ session: true })], stop = broken(t, 'orders');
  for (const each of locked) { await state.pay(each, 'capture', 'pi_1'); await state.pay(each, 'full_refund', 're_1'); }
  stop();
  // The shopper opens the thank-you page first: Checkout hands the order over with its money.
  assert.equal((await state.call(CART, {}, locked[0].key)).checkout.state, 'paid');
  assert.deepEqual([(await state.orders()).map(order => [order.paidOrder.orderId, order.finance.state]), (await state.orders())[0].refundedKey.endsWith(locked[0].orderId)], [[[locked[0].orderId, 'refunded']], true]);
  // The owner asks for missing orders: one still in the outbox waits for the minute that brings its money too.
  await state.plugin.invokeRoute('admin', { type: 'block_action', action_id: 'orders.import' }, { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/admin`, method: 'POST', user: { id: 'owner', role: 50 }, ui: { surface: 'admin-page' } });
  assert.equal((await state.orders()).length, 1);
  await state.cron();
  assert.deepEqual([(await state.orders()).map(order => order.finance.state), await state.outbox()], [['refunded', 'refunded'], []]);
});

test('an order with nothing to pay whose run dies before Orders hears: the next minute makes the order, and the one after changes nothing', async t => {
  const state = await store(t), { catalog_prices: prices, checkout_carts: carts } = state.collections;
  await prices.put('hat', { ...await prices.get('hat'), regular: { currency: 'USD', minor: '0' } });
  const free = async () => {
    const key = (await state.call('checkout/guest/prepare')).capability.capability;
    assert.equal((await state.call(CART, { lines: [{ catalogItemId: 'hat', quantity: 1 }], version: null }, key)).ok, true);
    return (await state.call(ADDONS_DOOR, { contact }, key)).checkout;
  };
  for (const down of [['orders'], ['orders', 'order_numbers'], ['order_numbers']]) {
    const known = (await state.orders()).length, stop = broken(t, ...down), { state: phase, order } = await free();
    stop();
    assert.deepEqual([phase, order.total.minor, (await state.orders()).length, (await state.outbox()).length], ['paid', '0', known, 1], down.join());
    await state.cron();
    assert.deepEqual([(await state.collections.orders.get(order.orderId)).paidOrder.total.minor, (await state.orders()).length, await state.outbox()], ['0', known + 1, []], down.join());
    const settled = state.rows();
    await state.cron();
    assert.deepEqual(state.rows(), settled, down.join());
  }
  // One that nothing cut short leaves nothing for the background check.
  assert.equal((await free()).state, 'paid');
  assert.deepEqual([(await state.orders()).map(order => order.number).sort(), await state.outbox(), (await carts.query()).items.length], [[1001, 1002, 1003, 1004], [], 4]);
});

test('a wrong payment on an ended checkout is shown on the free order the same cart makes next', async t => {
  const state = await store(t), locked = await state.lock({ session: true });
  assert.deepEqual((await state.pay(locked, 'capture', 'pi_1', 1)).review, ['AMOUNT_MISMATCH']);
  await state.door(SESSION_DOOR, { orderId: locked.orderId, lockVersion: 1, outcome: 'expired-unpaid', session: (await state.attemptOf(locked)).session });
  await state.collections.catalog_prices.put('hat', { ...await state.collections.catalog_prices.get('hat'), regular: { currency: 'USD', minor: '0' } });
  assert.equal((await state.call(ADDONS_DOOR, { contact }, locked.key)).checkout.state, 'paid');
  assert.deepEqual((await state.orders()).map(order => [order.paidOrder.total.minor, order.finance.review]), [['0', ['AMOUNT_MISMATCH']]]);
});

test('real bridge calls: a first capture, a refund, a repeat, a review and the busiest minute each stay within the sandbox\'s 30', async t => {
  const state = await store(t), spent = {};
  const spend = async (name, run) => { const { answer, calls } = await state.bridgeCalls(run); spent[name] = calls.length; assert.ok(calls.length > 0 && calls.length <= 30, `${name}: ${calls.length} ${calls}`); return answer; };
  const locked = await state.lock({ session: true });
  assert.equal((await spend('capture', () => state.pay(locked, 'capture', 'pi_1'))).result, 'applied');
  assert.equal((await spend('refund', () => state.pay(locked, 'partial_refund', 're_1', 100))).result, 'applied');
  assert.equal((await spend('duplicate', () => state.pay(locked, 'partial_refund', 're_1', 100))).result, 'duplicate');
  assert.equal((await spend('review', () => state.pay(locked, 'capture', 'pi_1', 1))).result, 'review');
  await spend('idle minute', state.cron);
  const stop = broken(t, 'orders'), waiting = [];
  for (let index = 0; index < 3; index++) await state.pay(waiting[index] = await state.lock({ session: true }), 'capture', 'pi_1');
  stop();
  await spend('minute with two to publish', state.cron);
  assert.equal((await state.orders()).length, 3);
  // Everything at once: orders to publish, five left carts, expired carts and keys, and old guesses. Money goes first and nothing overruns.
  const past = String(Math.floor(Date.now() / 1000) - 60), carts = state.collections.checkout_carts;
  for (let index = 0; index < 6; index++) {
    const left = await state.lock({ session: true }), { session } = await state.attemptOf(left);
    await state.door(SESSION_DOOR, { orderId: left.orderId, lockVersion: 1, outcome: 'expired-unpaid', session });
    const { id, record } = await state.cartOf(left);
    await carts.put(id, { ...record, remindAt: past, attempts: record.attempts.map(a => ({ ...a, endedAt: +past - 36_000 })) });
    await carts.put('old-' + index, { attempts: [], cart: { lines: [] }, cartExpires: past });
    await state.collections.checkout_guest_capabilities.put('old-' + index, { cartId: 'old-' + index, expiresAt: past });
    for (let guess = 0; guess < 10; guess++) await state.collections.order_lookup_guesses.put(`old-${index}-${guess}`, { tries: 5, expiresAt: +past });
  }
  await spend('busiest minute', state.cron);
  assert.deepEqual([(await state.orders()).length, await state.outbox()], [4, []]);
  // Later minutes finish the rest.
  for (let minute = 0; minute < 12; minute++) await spend('catching up', state.cron);
  assert.deepEqual([(await state.collections.order_lookup_guesses.query()).items.length, (await carts.query({ where: { cartExpires: { lt: past + '1' } } })).items.filter(({ id }) => id.startsWith('old-')).length,
    (await carts.query({ where: { leftKey: { gt: '' } } })).items.length], [0, 0, 6]);
  console.log('bridge calls', JSON.stringify(spent));
});

test('money is applied to the account an order was locked to, whatever the store is bound to now', async t => {
  const state = await store(t), locked = await state.lock({ session: true });
  await state.settings.set('checkoutHost', { ...HOST_BINDING, merchantAccountId: 'acct_new' });
  assert.equal((await state.pay(locked, 'capture', 'pi_1')).state, 'paid');
  await state.settings.delete('checkoutHost');
  assert.equal((await state.pay(locked, 'full_refund', 're_1')).state, 'refunded');
});
