import test from 'node:test';
import assert from 'node:assert/strict';
import { ordersBlocks } from '../../../dist/features/orders/index.js';
import { ordersMemory } from '../../helpers/orders-memory.mjs';
import { createHistory, createOrders, historyRecord, measureOne, orderId } from '../../../scripts/bench-orders-scaling.mjs';

const row = (rows, shape, n, op, phase) => rows.find((sample) => sample.shape === shape && sample.n === n && sample.op === op && sample.phase === phase);
const money = { currency: 'USD', minor: '100' };
const paid = (id, paidAt) => ({ schema: 'dinkuskit.commerce.paid-order/v1', orderId: id, receiptId: 'receipt-' + id, attemptId: 'attempt-' + id, mode: 'test', paidAt,
  lines: [{ catalogItemId: 'synthetic-hat', name: 'Synthetic hat', quantity: 1, unitPrice: money }], total: money,
  contactSnapshot: { schema: 'dinkuskit.commerce.checkout-contact/v1', requirePhoneNumber: false, revision: null,
    contact: { email: 'shopper@buyer.test', delivery: { name: 'Shopper', line1: '1 Example Way', city: 'Testville', postalCode: '00000', country: 'US' } } } });
const route = (input) => ({ user: { role: 50 }, ui: { surface: 'admin-page' }, input });
const load = route({ type: 'page_load', page: '/orders' });
const open = (id) => route({ type: 'block_action', action_id: 'orders.open:' + encodeURIComponent(id) });
const ids = (view) => view.blocks.flatMap((block) => block.elements ?? []).filter((element) => element.action_id?.startsWith('orders.open:')).map((element) => decodeURIComponent(element.action_id.slice(12)));

test('detail reads stay bounded as the modern history grows, and later pages still check the prefix', async () => {
  const measured = [];
  for (const n of [25, 250, 1000]) {
    for (const shape of ['modern', 'legacy', 'mixed']) measured.push(...await measureOne(shape, n));
  }
  for (const n of [25, 250, 1000]) {
    for (const phase of ['cold', 'warm']) {
      const detail = row(measured, 'modern', n, 'detail', phase);
      assert.equal(detail.queries, 1, 'detail queries ' + n);
      assert.equal(detail.counts, 0);
      assert.equal(detail.gets, 1);
      assert.equal(detail.writes, 0);
      assert.equal(detail.recordsRead, 1);
      assert.equal(detail.recordsValidated, 1);
      assert.equal(detail.recordsSorted, 0);
      assert.equal(detail.ship, 0);
      assert.equal(detail.labels, 1);
      assert.deepEqual(detail.shapes, ['{"paidKey":null} paidKey desc']);
    }
    const first = row(measured, 'modern', n, 'first-page', 'warm');
    assert.equal(first.queries, 2);
    assert.equal(first.counts, 1);
    assert.equal(first.gets, 0);
    assert.equal(first.recordsRead, n === 25 ? 25 : 100);
    assert.equal(first.recordsValidated, 25);
    assert.equal(first.ship, 1);
    assert.equal(first.labels, 0);
    const later = row(measured, 'modern', n, 'later-page', 'warm');
    assert.equal(later.ship, 0);
    assert.equal(later.recordsValidated, n);
    assert.equal(later.queries, Math.ceil(n / 100) + 1);
    assert.equal(later.recordsRead, n);
  }
  assert.equal(row(measured, 'modern', 1000, 'full-traversal', 'warm').queries, 260);
  assert.equal(row(measured, 'modern', 1000, 'full-traversal', 'warm').ship, 1);
  assert.equal(row(measured, 'modern', 1000, 'pageOrders-first', 'warm').recordsValidated, 25);
  assert.equal(row(measured, 'modern', 1000, 'pageOrders-first', 'warm').recordsRead, 100);
  assert.equal(row(measured, 'modern', 1000, 'pageOrders-later', 'warm').recordsValidated, 1000);
  assert.equal(row(measured, 'modern', 1000, 'listOrders', 'warm').recordsSorted, 1000);
  assert.equal(row(measured, 'modern', 1000, 'listOrders', 'warm').queries, 10);

  for (const [n, legacy] of [[25, 1], [250, 3], [1000, 10]]) {
    const warm = row(measured, 'legacy', n, 'detail', 'warm');
    assert.equal(warm.queries, legacy);
    assert.equal(warm.counts, 0);
    assert.equal(warm.gets, 1);
    assert.equal(warm.writes, 0);
    assert.equal(warm.recordsRead, n + 1);
    assert.equal(warm.recordsValidated, n + 1);
    assert.equal(warm.ship, 0);
    assert.ok(warm.shapes.every((shape) => shape.startsWith('{"paidKey":null}')));
    const cold = row(measured, 'legacy', n, 'detail', 'cold');
    assert.equal(cold.writes, n);
    assert.equal(cold.queries, legacy);
    assert.equal(cold.counts, 0);
    assert.equal(cold.gets, n + 2);
    assert.equal(cold.recordsRead, n * 2 + 2);
    assert.equal(cold.recordsValidated, n + 1);
  }
  const mixed = row(measured, 'mixed', 1000, 'detail', 'warm');
  assert.equal(mixed.queries, 1);
  assert.equal(mixed.recordsRead, 101);
  assert.equal(mixed.recordsValidated, 101);
  assert.equal(mixed.ship, 0);
  assert.equal(row(measured, 'mixed', 1000, 'detail', 'cold').writes, 100);
});

test('the bench index lists paidKey order the same way the orders stand-in does', async () => {
  const memory = ordersMemory();
  const stats = { queries: 0, counts: 0, gets: 0, writes: 0, recordsRead: 0, recordsValidated: 0, recordsSorted: 0, ship: 0, labels: 0, shapes: [] };
  const indexed = createOrders(stats);
  for (let index = 1; index <= 40; index += 1) {
    const record = historyRecord('mixed', index);
    assert.equal((await memory.compareAndSet(record.id, null, record.data)).applied, true);
    assert.equal((await indexed.compareAndSet(record.id, null, structuredClone(record.data))).applied, true);
  }
  const listed = async (collection, options) => (await collection.query(options)).items.map((item) => item.id);
  const desc = { orderBy: { paidKey: 'desc' }, limit: 10 };
  const first = await memory.query(desc);
  assert.equal(first.hasMore, true);
  assert.deepEqual(await listed(indexed, desc), first.items.map((item) => item.id));
  assert.deepEqual(await listed(indexed, { ...desc, cursor: first.cursor }), await listed(memory, { ...desc, cursor: first.cursor }));
  const missing = { where: { paidKey: null }, orderBy: { paidKey: 'asc' }, limit: 100 };
  assert.deepEqual(await listed(indexed, missing), await listed(memory, missing));
  assert.deepEqual(await indexed.count(), await memory.count());
  assert.deepEqual(await indexed.count({ paidKey: null }), await memory.count({ paidKey: null }));
});

async function kept(orders, count, paidKey) {
  for (let index = 1; index <= count; index += 1) {
    const id = orderId(index);
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
    await orders.compareAndSet(id, null, { paidOrder: paid(id, at), number: 1000 + index, revision: 1, ...(paidKey ? { paidKey: at + ' ' + id } : {}) });
  }
}

test('a malformed order on another page does not hide a valid order, and the opened one still fails closed', async () => {
  const orders = ordersMemory();
  const numbers = ordersMemory();
  await kept(orders, 30, true);
  await numbers.compareAndSet('next', null, { next: 1031 });
  orders.rows.get('order-00030').value.paidOrder.total.minor = '1.00';
  const ctx = { storage: { orders, order_numbers: numbers } };
  assert.match(JSON.stringify(await ordersBlocks(load, ctx)), /Orders unavailable/);
  const detail = JSON.stringify(await ordersBlocks(open('order-00001'), ctx));
  assert.match(detail, /receipt-order-00001/);
  assert.match(detail, /1 Example Way/);
  assert.match(detail, /#1001/);
  assert.match(detail, /Version: 1/);
  assert.doesNotMatch(detail, /Orders unavailable/);
  assert.match(JSON.stringify(await ordersBlocks(open('order-00030'), ctx)), /Orders unavailable/);
  const legacy = ordersMemory();
  await kept(legacy, 4, false);
  legacy.rows.get('order-00002').value.paidOrder.total.minor = '1.00';
  const legacyNumbers = ordersMemory();
  await legacyNumbers.compareAndSet('next', null, { next: 1001 });
  assert.match(JSON.stringify(await ordersBlocks(open('order-00004'), { storage: { orders: legacy, order_numbers: legacyNumbers } })), /Orders unavailable/);
});

test('opening one order numbers the pre-paidKey set oldest first and does not ask Ship', async () => {
  const seed = async () => {
    const orders = ordersMemory();
    const numbers = ordersMemory();
    await numbers.compareAndSet('next', null, { next: 1002 });
    for (const [id, at] of [['late', '2026-03-03T00:00:00.000Z'], ['early', '2026-01-01T00:00:00.000Z'], ['mid', '2026-02-02T00:00:00.000Z']]) {
      await orders.compareAndSet(id, null, { paidOrder: paid(id, at), revision: 1 });
    }
    await orders.compareAndSet('kept', null, { paidOrder: paid('kept', '2026-04-04T00:00:00.000Z'), number: 1001, revision: 1, paidKey: '2026-11-23T00:00:00.000Z kept' });
    return { storage: { orders, order_numbers: numbers } };
  };
  const byList = await seed();
  const byDetail = await seed();
  let ships = 0;
  const services = { ship: async () => { ships += 1; }, labelPage: async () => 'https://ship.example.test/kept' };
  await ordersBlocks(load, byList, services);
  assert.equal(ships, 1);
  ships = 0;
  const detail = JSON.stringify(await ordersBlocks(open('kept'), byDetail, services));
  assert.equal(ships, 0);
  assert.match(detail, /#1001/);
  assert.match(detail, /https:\/\/ship\.example\.test\/kept/);
  const numbersOf = (ctx) => ['early', 'mid', 'late'].map((id) => ctx.storage.orders.rows.get(id).value.number);
  assert.deepEqual(numbersOf(byDetail), [1002, 1003, 1004]);
  assert.deepEqual(numbersOf(byDetail), numbersOf(byList));
  const again = byDetail.storage.orders.writes;
  await ordersBlocks(open('kept'), byDetail, services);
  assert.equal(byDetail.storage.orders.writes, again);
  ships = 0;
  await ordersBlocks(route({ type: 'block_action', action_id: 'orders.list', value: 0 }), byList, services);
  assert.equal(ships, 0);
});

test('an order with a paidKey and no number is numbered directly when opened, even past page 0 with a malformed page-0 record', async () => {
  const orders = ordersMemory();
  const numbers = ordersMemory();
  await numbers.compareAndSet('next', null, { next: 1002 });
  await orders.compareAndSet('numbered', null, { paidOrder: paid('numbered', '2026-02-02T00:00:00.000Z'), number: 1001, revision: 1, paidKey: '2026-11-01T00:00:00.000Z numbered' });
  await orders.compareAndSet('plain', null, { paidOrder: paid('plain', '2026-01-01T00:00:00.000Z'), revision: 1, paidKey: '2026-11-02T00:00:00.000Z plain' });
  const ctx = { storage: { orders, order_numbers: numbers } };
  await ordersBlocks(open('numbered'), ctx);
  assert.equal(orders.rows.get('plain').value.number, undefined);
  await ordersBlocks(load, ctx);
  assert.equal(orders.rows.get('plain').value.number, 1002);
  const fresh = ordersMemory();
  const counter = ordersMemory();
  await counter.compareAndSet('next', null, { next: 1001 });
  for (let index = 1; index <= 26; index += 1) {
    const id = orderId(index);
    const at = new Date(Date.UTC(2026, 0, index)).toISOString();
    await fresh.compareAndSet(id, null, { paidOrder: paid(id, at), revision: 1, paidKey: at + ' ' + id });
  }
  // order-00026 sits on page 0 (newest first) and is malformed; order-00001 sits at position #26 (past page 0).
  fresh.rows.get('order-00026').value.paidOrder.total.minor = '1.00';
  // Pre-paidKey orders paid before and after order-00001 verify oldest-payment-first numbering across the combined set.
  await fresh.compareAndSet('legacy-early', null, { paidOrder: paid('legacy-early', '2025-12-31T00:00:00.000Z'), revision: 1 });
  await fresh.compareAndSet('legacy-late', null, { paidOrder: paid('legacy-late', '2026-02-01T00:00:00.000Z'), revision: 1 });
  const queries = [];
  const watched = {
    get: fresh.get,
    getVersioned: fresh.getVersioned,
    compareAndSet: fresh.compareAndSet,
    count: () => { throw new Error('must not count page 0'); },
    query: async (options) => { queries.push(options); return fresh.query(options); },
  };
  const detail = JSON.stringify(await ordersBlocks(open('order-00001'), { storage: { orders: watched, order_numbers: counter } }));
  assert.doesNotMatch(detail, /Orders unavailable/);
  assert.match(detail, /#1002/);
  assert.equal(fresh.rows.get('legacy-early').value.number, 1001);
  assert.equal(fresh.rows.get('order-00001').value.number, 1002);
  assert.equal(fresh.rows.get('legacy-late').value.number, 1003);
  assert.equal(fresh.rows.get('order-00002').value.number, undefined);
  assert.equal(fresh.rows.get('order-00025').value.number, undefined);
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0].where, { paidKey: null });
  // Opening the malformed unnumbered paidKey order itself still fails closed before writing.
  const writesBefore = fresh.writes;
  assert.match(JSON.stringify(await ordersBlocks(open('order-00026'), { storage: { orders: watched, order_numbers: counter } })), /Orders unavailable/);
  assert.equal(fresh.writes, writesBefore);
});

test('walking the list still shows every order once, newest kept first', async () => {
  const history = await createHistory('modern', 25);
  const seen = [];
  let offset = 0;
  for (let page = 0; page < 3; page += 1) {
    const view = await ordersBlocks(route(page === 0
      ? { type: 'page_load', page: '/orders' }
      : { type: 'block_action', action_id: 'orders.list', value: offset }), { storage: { orders: history.orders, order_numbers: history.numbers } });
    seen.push(...ids(view));
    const next = view.blocks.flatMap((block) => block.elements ?? []).find((element) => element.label === 'Next');
    if (!next) break;
    offset = next.value;
  }
  assert.deepEqual(seen, Array.from({ length: 25 }, (_, index) => orderId(25 - index)));
});
