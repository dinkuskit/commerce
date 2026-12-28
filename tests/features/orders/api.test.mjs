import test from 'node:test';
import assert from 'node:assert/strict';
import BetterSqlite3 from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import { createSettingsAccess } from 'emdash';
import { OptionsRepository } from 'emdash/internal/plugins/host';
import { ORDERS_API_ROUTE, completeOrder, correctDelivery, createPaidOrderReceiver, ordersApi, ordersBlocks } from '../../../dist/features/orders/index.js';
import { saveMerchantStoreSettings } from '../../../dist/features/store-settings/index.js';
import { ordersMemory } from '../../helpers/orders-memory.mjs';

const collection = ordersMemory;
const usd = minor => ({ currency: 'USD', minor });
const delivery = { name: 'Fixture Shopper', line1: '1 Example Way', city: 'Testville', postalCode: '00000', country: 'US' };
const order = (id, extra = {}) => ({ schema: 'dinkuskit.commerce.paid-order/v1', orderId: id, receiptId: 'r-' + id, attemptId: 'a-' + id, paidAt: '2026-10-10T01:00:00Z',
  lines: [{ catalogItemId: 'hat', quantity: 1, name: 'Hat', unitPrice: usd('100') }], total: usd('100'),
  contactSnapshot: { schema: 'dinkuskit.commerce.checkout-contact/v1', requirePhoneNumber: false, revision: null, contact: { email: 'shopper@example.com', delivery } }, ...extra });
// Real plugin settings, so address checks read the store's shipping countries as the Orders page does.
function settings() {
  const sqlite = new BetterSqlite3(':memory:');
  sqlite.exec('CREATE TABLE options (name TEXT PRIMARY KEY, value TEXT NOT NULL, revision TEXT NOT NULL)');
  return createSettingsAccess(new OptionsRepository(new Kysely({ dialect: new SqliteDialect({ database: sqlite }) })), 'dinkus-commerce', {});
}
async function store(...orders) {
  const kept = collection(), numbers = collection(), shop = settings();
  const receiver = createPaidOrderReceiver(kept, numbers);
  for (const paid of orders) await receiver.receive(paid);
  return { kept, shop, call: (input, role = 50) => ordersApi({ user: { id: 'agent', role }, input }, { storage: { orders: kept, order_numbers: numbers }, settings: shop }) };
}

test('only Editors and Administrators reach the orders route, which keeps its route id', async () => {
  assert.equal(ORDERS_API_ROUTE, 'orders');
  const { call } = await store(order('o1'));
  for (const role of [30, 20, null, '50']) await assert.rejects(call({ action: 'list' }, role), /Orders require an Editor or Administrator/);
  await assert.rejects(ordersApi({ input: { action: 'list' } }, { storage: {} }), /Orders require an Editor or Administrator/);
  // Staff work orders too (commerce-orders-staff-access-001).
  assert.equal((await call({ action: 'list' }, 40)).total, 1);
});

test('show returns the order as agents see it, with its number, version, status and test mark', async () => {
  const live = order('o2', { mode: 'live', paymentId: 'pay-1', variantSelections: [{ schema: 'dinkuskit.commerce.variant-selection/v1', productId: 'shirt', catalogItemId: 'hat', selections: [], fulfillment: 'physical' }] });
  const { call, kept } = await store(order('o1'), live, order('o3', { mode: 'test' }));
  const shown = (await call({ action: 'show', orderId: 'o2' })).order;
  assert.deepEqual(shown, { orderId: 'o2', number: 1002, version: 1, status: 'processing', test: false, paidAt: '2026-10-10T01:00:00Z',
    total: usd('100'), lines: live.lines, choices: live.variantSelections, shipTo: delivery, email: 'shopper@example.com', phone: null, completed: null,
    // Orders paid before billing was recorded carry none.
    billTo: null, billToMatchesShipTo: false, finance: null });
  assert.equal((await call({ action: 'show', orderId: 'o1' })).order.test, true);
  assert.equal((await call({ action: 'show', orderId: 'o3' })).order.test, true);
  assert.deepEqual(await call({ action: 'show', orderId: 'missing' }), { order: null });
  // The owner's corrected address is where the order goes now.
  assert.equal(await correctDelivery(kept, 'o1', 1, { ...delivery, line1: '2 Corrected Road' }, ['US']), 'saved');
  const corrected = (await call({ action: 'show', orderId: 'o1' })).order;
  assert.equal(corrected.shipTo.line1, '2 Corrected Road');
  assert.equal(corrected.version, 2);
});

test('agents get the billing copy and whether it matches where the order goes now', async () => {
  const contact = billing => ({ contactSnapshot: { schema: 'dinkuskit.commerce.checkout-contact/v1', requirePhoneNumber: false, revision: null,
    contact: { email: 'shopper@example.com', delivery, billing } } });
  const elsewhere = { name: 'Bill Payer', line1: '9 Billing Way', city: 'Toronto', region: 'ON', postalCode: 'M5V 1A1', country: 'CA' };
  const { call, kept } = await store(order('same', contact({ ...delivery })), order('other', contact(elsewhere)));
  const same = (await call({ action: 'show', orderId: 'same' })).order;
  assert.deepEqual([same.billTo, same.billToMatchesShipTo], [delivery, true]);
  const other = (await call({ action: 'show', orderId: 'other' })).order;
  assert.deepEqual([other.billTo, other.billToMatchesShipTo], [elsewhere, false]);
  // Correcting the delivery address never changes billing, so the two no longer match.
  assert.equal(await correctDelivery(kept, 'same', 1, { ...delivery, line1: '2 Corrected Road' }, ['US']), 'saved');
  const corrected = (await call({ action: 'show', orderId: 'same' })).order;
  assert.deepEqual([corrected.billTo, corrected.billToMatchesShipTo], [delivery, false]);
});

test('list pages by order number, 50 at a time, and filters by status', async () => {
  const many = Array.from({ length: 53 }, (_, i) => order('o' + String(i).padStart(2, '0')));
  const { call, kept } = await store(...many);
  const first = await call({ action: 'list' });
  assert.equal(first.orders.length, 50);
  assert.equal(first.total, 53);
  assert.equal(first.next, 50);
  assert.deepEqual(first.orders.slice(0, 3).map(o => o.number), [1001, 1002, 1003]);
  const last = await call({ action: 'list', offset: 50 });
  assert.deepEqual(last.orders.map(o => o.number), [1051, 1052, 1053]);
  assert.equal(Object.hasOwn(last, 'next'), false);
  assert.deepEqual(await call({ action: 'list', offset: 60 }), { orders: [], total: 53 });
  assert.equal(await completeOrder(kept, 'o07', 1, {}, '2026-10-10T18:00:00.000Z'), 'saved');
  const done = await call({ action: 'list', status: 'completed' });
  assert.deepEqual(done.orders.map(o => [o.orderId, o.status, o.version]), [['o07', 'completed', 2]]);
  assert.equal((await call({ action: 'list', status: 'processing' })).total, 52);
});

test('list order: omitted and "oldest" keep the existing order; "newest" matches the Orders screen', async () => {
  const kept = collection();
  // paidKey is "<time Orders kept it> <order id>"; orders kept before 22 Nov 2026 have none. Every order here has
  // the same paidAt, so only that kept time (then the order id in the key) can order them.
  const records = [
    ['a-old', undefined, 1001], ['b-old', undefined, 1002],
    ['k-first', '2026-11-23T08:00:00.000Z k-first', 1003],
    ['k-tie-a', '2026-11-23T09:00:00.000Z k-tie-a', 1004], ['k-tie-z', '2026-11-23T09:00:00.000Z k-tie-z', 1005],
    ['k-last', '2026-11-23T10:00:00.000Z k-last', 1006],
  ];
  for (const [id, paidKey, number] of records) await kept.compareAndSet(id, null,
    { paidOrder: order(id), number, revision: 1, ...(paidKey && { paidKey }) });
  const call = input => ordersApi({ user: { id: 'agent', role: 50 }, input }, { storage: { orders: kept }, settings: settings() });
  const ids = answer => answer.orders.map(o => o.orderId);
  // The native Orders screen (#266): newest kept first, missing paidKey first, ties by the id in the key.
  const screen = await ordersBlocks({ user: { role: 50 }, ui: { surface: 'admin-page' }, input: { type: 'page_load', page: '/orders' } }, { storage: { orders: kept } });
  const shown = screen.blocks.flatMap(block => block.elements ?? []).filter(e => e.action_id?.startsWith('orders.open:')).map(e => decodeURIComponent(e.action_id.slice(12)));
  const newest = ['b-old', 'a-old', 'k-last', 'k-tie-z', 'k-tie-a', 'k-first'];
  assert.deepEqual(shown, newest, 'the Orders screen order this API must match');
  const oldest = ['k-first', 'k-tie-a', 'k-tie-z', 'k-last', 'a-old', 'b-old'];
  const omitted = await call({ action: 'list' });
  assert.deepEqual(ids(omitted), oldest);
  assert.deepEqual(await call({ action: 'list', order: 'oldest' }), omitted, 'omitted is exactly "oldest"');
  const asked = await call({ action: 'list', order: 'newest' });
  assert.deepEqual(ids(asked), shown, '"newest" is the Orders screen chronology');
  assert.deepEqual([asked.total, Object.hasOwn(asked, 'next')], [6, false]);
});

test('list order pages with status filters, with no duplicates or skips at page boundaries', async () => {
  const many = Array.from({ length: 53 }, (_, i) => order('o' + String(i).padStart(2, '0')));
  const { call, kept } = await store(...many);
  const numbers = answer => answer.orders.map(o => o.number);
  const descending = Array.from({ length: 53 }, (_, i) => 1053 - i);
  assert.deepEqual(await call({ action: 'list', order: 'oldest' }), await call({ action: 'list' }));
  const first = await call({ action: 'list', order: 'newest' });
  assert.deepEqual([first.total, first.next, numbers(first)], [53, 50, descending.slice(0, 50)]);
  const last = await call({ action: 'list', order: 'newest', offset: 50 });
  assert.deepEqual([numbers(last), Object.hasOwn(last, 'next')], [[1003, 1002, 1001], false]);
  assert.deepEqual([...numbers(first), ...numbers(last)], descending);
  assert.equal(new Set([...numbers(first), ...numbers(last)]).size, 53);
  assert.deepEqual(await call({ action: 'list', order: 'newest', offset: 53 }), { orders: [], total: 53 });
  assert.deepEqual(numbers(await call({ action: 'list', order: 'oldest', offset: 50 })), [1051, 1052, 1053]);
  for (const id of ['o00', 'o07', 'o52']) assert.equal(await completeOrder(kept, id, 1, {}, '2026-10-10T18:00:00.000Z'), 'saved');
  assert.deepEqual(numbers(await call({ action: 'list', status: 'completed', order: 'oldest' })), [1001, 1008, 1053]);
  assert.deepEqual(numbers(await call({ action: 'list', status: 'completed', order: 'newest' })), [1053, 1008, 1001]);
  assert.deepEqual(numbers(await call({ action: 'list', status: 'completed', order: 'newest', offset: 1 })), [1008, 1001]);
  const openNewest = await call({ action: 'list', status: 'processing', order: 'newest' });
  assert.deepEqual([openNewest.total, numbers(openNewest), Object.hasOwn(openNewest, 'next')],
    [50, descending.filter(n => ![1001, 1008, 1053].includes(n)), false], 'exactly one full page has no next');
  assert.deepEqual(numbers(await call({ action: 'list', status: 'processing', order: 'newest', offset: 49 })), [1002]);
  assert.deepEqual(numbers(await call({ action: 'list', status: 'processing', order: 'oldest', offset: 49 })), [1052]);
  assert.deepEqual(await call({ action: 'list', status: 'processing', order: 'newest', offset: 50 }), { orders: [], total: 50 });
});

test('list keyset cursor handles concurrent new orders under newest and oldest with zero duplicates or skips', async () => {
  const kept = collection();
  const put = (i, extra = {}) => {
    const id = 'o' + String(i).padStart(3, '0');
    const paidKey = new Date(Date.UTC(2026, 10, 1) + i * 1000).toISOString() + ' ' + id;
    return kept.compareAndSet(id, null, { paidOrder: order(id), number: 1000 + i, revision: 1, paidKey, ...extra });
  };
  for (let i = 1; i <= 53; i++) await put(i);
  const call = input => ordersApi({ user: { id: 'agent', role: 50 }, input }, { storage: { orders: kept }, settings: settings() });
  const numbers = answer => answer.orders.map(o => o.number);

  // Page 1 newest: 1053..1004; returns opaque nextCursor (plus first-page next: 50 for compatibility).
  const newest1 = await call({ action: 'list', order: 'newest' });
  assert.equal(newest1.total, 53);
  assert.equal(newest1.next, 50);
  assert.match(newest1.nextCursor, /^ord1_[A-Za-z0-9_-]+$/);
  assert.deepEqual(numbers(newest1), Array.from({ length: 50 }, (_, i) => 1053 - i));

  // A brand new order (#1054) arrives concurrently AND an order on page 1 (#1050) is completed.
  await put(54);
  assert.equal(await completeOrder(kept, 'o050', 1, {}, '2026-10-10T18:00:00.000Z'), 'saved');

  // Page 2 newest using cursor: starts cleanly at 1003..1001 — zero duplicates, zero skips, no numeric `next`.
  const newest2 = await call({ action: 'list', order: 'newest', cursor: newest1.nextCursor });
  assert.deepEqual(numbers(newest2), [1003, 1002, 1001]);
  assert.equal(newest2.total, 54);
  assert.equal(Object.hasOwn(newest2, 'next'), false);
  assert.equal(Object.hasOwn(newest2, 'nextCursor'), false);
  const newestCombined = [...numbers(newest1), ...numbers(newest2)];
  assert.equal(newestCombined.length, 53);
  assert.equal(new Set(newestCombined).size, 53);

  // Now walk oldest-first across pages while another new order (#1055) arrives between page 1 and page 2.
  const oldest1 = await call({ action: 'list', order: 'oldest' });
  assert.equal(oldest1.orders.length, 50);
  assert.match(oldest1.nextCursor, /^ord1_[A-Za-z0-9_-]+$/);
  assert.deepEqual(numbers(oldest1), Array.from({ length: 50 }, (_, i) => 1001 + i));

  await put(55);
  const oldest2 = await call({ action: 'list', order: 'oldest', cursor: oldest1.nextCursor });
  assert.deepEqual(numbers(oldest2), [1051, 1052, 1053, 1054, 1055]);
  assert.equal(oldest2.total, 55);
  assert.equal(Object.hasOwn(oldest2, 'next'), false);
  assert.equal(Object.hasOwn(oldest2, 'nextCursor'), false);
  const oldestCombined = [...numbers(oldest1), ...numbers(oldest2)];
  assert.equal(oldestCombined.length, 55);
  assert.equal(new Set(oldestCombined).size, 55);

  // Wrong-direction cursors fail closed.
  await assert.rejects(call({ action: 'list', cursor: newest1.nextCursor }), /Invalid orders request/);
  await assert.rejects(call({ action: 'list', order: 'oldest', cursor: newest1.nextCursor }), /Invalid orders request/);
  await assert.rejects(call({ action: 'list', order: 'newest', cursor: oldest1.nextCursor }), /Invalid orders request/);
  // Combining cursor and offset fails closed (even offset: 0).
  await assert.rejects(call({ action: 'list', order: 'newest', cursor: newest1.nextCursor, offset: 0 }), /Invalid orders request/);
  await assert.rejects(call({ action: 'list', order: 'oldest', cursor: oldest1.nextCursor, offset: 50 }), /Invalid orders request/);
});

test('list keyset cursor bridges legacy paidKey:null and modern paidKey orders without duplicates or drops', async () => {
  const kept = collection();
  // 52 legacy orders (no paidKey) and 52 modern orders (with paidKey) -> 104 orders across 3 pages in both directions.
  for (let i = 1; i <= 52; i++) {
    const id = 'leg-' + String(i).padStart(3, '0');
    await kept.compareAndSet(id, null, { paidOrder: order(id), number: 1000 + i, revision: 1 });
  }
  for (let i = 1; i <= 52; i++) {
    const id = 'mod-' + String(i).padStart(3, '0');
    const paidKey = new Date(Date.UTC(2026, 10, 1) + i * 1000).toISOString() + ' ' + id;
    await kept.compareAndSet(id, null, { paidOrder: order(id), number: 2000 + i, revision: 1, paidKey });
  }
  const call = input => ordersApi({ user: { id: 'agent', role: 50 }, input }, { storage: { orders: kept }, settings: settings() });
  const walkAll = async (orderDir, extra = {}) => {
    const seen = [];
    let cursor;
    let pages = 0;
    do {
      const page = await call({ action: 'list', order: orderDir, ...extra, ...(cursor ? { cursor } : {}) });
      if (cursor) assert.equal(Object.hasOwn(page, 'next'), false);
      seen.push(...page.orders.map(o => o.orderId));
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    return { seen, pages };
  };

  const legacyDesc = Array.from({ length: 52 }, (_, i) => 'leg-' + String(52 - i).padStart(3, '0'));
  const modernDesc = Array.from({ length: 52 }, (_, i) => 'mod-' + String(52 - i).padStart(3, '0'));
  const newest = await walkAll('newest');
  assert.equal(newest.pages, 3);
  assert.deepEqual(newest.seen, [...legacyDesc, ...modernDesc]);

  const modernAsc = [...modernDesc].reverse();
  const legacyAsc = [...legacyDesc].reverse();
  const oldest = await walkAll('oldest');
  assert.equal(oldest.pages, 3);
  assert.deepEqual(oldest.seen, [...modernAsc, ...legacyAsc]);

  // Exact modern-to-legacy page boundary: 50 modern + 2 legacy under "oldest".
  const exact = collection();
  for (let i = 1; i <= 50; i++) {
    const id = 'm-' + String(i).padStart(2, '0');
    await exact.compareAndSet(id, null, { paidOrder: order(id), number: 1000 + i, revision: 1, paidKey: new Date(Date.UTC(2026, 10, 1) + i * 1000).toISOString() + ' ' + id });
  }
  for (let i = 1; i <= 2; i++) {
    const id = 'l-' + String(i).padStart(2, '0');
    await exact.compareAndSet(id, null, { paidOrder: order(id), number: 2000 + i, revision: 1 });
  }
  const exactCall = input => ordersApi({ user: { id: 'agent', role: 50 }, input }, { storage: { orders: exact }, settings: settings() });
  const p1 = await exactCall({ action: 'list', order: 'oldest' });
  assert.equal(p1.orders.length, 50);
  assert.ok(p1.nextCursor);
  const p2 = await exactCall({ action: 'list', order: 'oldest', cursor: p1.nextCursor });
  assert.deepEqual(p2.orders.map(o => o.orderId), ['l-01', 'l-02']);
  assert.equal(Object.hasOwn(p2, 'nextCursor'), false);
});

test('complete and reopen follow the Orders page rules and report the order as it now stands', async () => {
  const { call } = await store(order('o1'));
  const saved = await call({ action: 'complete', orderId: 'o1', version: 1, carrier: 'USPS', tracking: '9400 SYNTHETIC' });
  assert.equal(saved.result, 'saved');
  assert.equal(saved.order.status, 'completed');
  assert.equal(saved.order.version, 2);
  assert.equal(saved.order.completed.carrier, 'USPS');
  assert.equal(saved.order.completed.tracking, '9400 SYNTHETIC');
  // A stale version, an already Completed order and a bad carrier change nothing.
  assert.equal((await call({ action: 'complete', orderId: 'o1', version: 1 })).result, 'outdated');
  assert.equal((await call({ action: 'complete', orderId: 'o1', version: 2 })).result, 'outdated');
  assert.equal((await call({ action: 'reopen', orderId: 'o1', version: 1 })).result, 'outdated');
  const reopened = await call({ action: 'reopen', orderId: 'o1', version: 2 });
  assert.equal(reopened.result, 'saved');
  assert.deepEqual([reopened.order.status, reopened.order.version, reopened.order.completed], ['processing', 3, null]);
  assert.equal((await call({ action: 'reopen', orderId: 'o1', version: 3 })).result, 'outdated');
  const refused = await call({ action: 'complete', orderId: 'o1', version: 3, carrier: 'x'.repeat(65) });
  assert.deepEqual([refused.result, refused.order.status, refused.order.version], ['invalid', 'processing', 3]);
  assert.deepEqual(await call({ action: 'complete', orderId: 'missing', version: 1 }), { result: 'not_found' });
});

test('address corrects where a Processing order goes, only to a country the store ships to', async () => {
  const { call, shop } = await store(order('o1'));
  await saveMerchantStoreSettings(shop, { expectedRevision: null, storeCountry: 'US', shippingCountries: ['US', 'CA'] });
  const corrected = { name: 'Fixture Shopper', line1: '2 Corrected Road', line2: 'Unit 4', city: 'Testville', region: 'TN', postalCode: '00001', country: 'us' };
  const saved = await call({ action: 'address', orderId: 'o1', version: 1, address: corrected });
  assert.equal(saved.result, 'saved');
  assert.deepEqual([saved.order.shipTo, saved.order.version, saved.order.status], [{ ...corrected, country: 'US' }, 2, 'processing']);
  // A stale version, a country the store does not ship to and a bad address change nothing.
  assert.equal((await call({ action: 'address', orderId: 'o1', version: 1, address: delivery })).result, 'outdated');
  for (const address of [{ ...delivery, country: 'GB' }, { ...delivery, line1: '' }, { ...delivery, city: 'x'.repeat(201) }, { ...delivery, phone: '1' }, 'US', null]) {
    const refused = await call({ action: 'address', orderId: 'o1', version: 2, address });
    assert.deepEqual([refused.result, refused.order.shipTo.line1, refused.order.version], ['invalid', '2 Corrected Road', 2], JSON.stringify(address));
  }
  // Canada is on the list; optional lines may be left out.
  const canada = { name: 'Fixture Shopper', line1: '9 Maple Street', city: 'Toronto', postalCode: 'M5V 1A1', country: 'CA' };
  assert.deepEqual((await call({ action: 'address', orderId: 'o1', version: 2, address: canada })).order.shipTo, canada);
  // A Completed order's address is locked: move it back to Processing first.
  assert.equal((await call({ action: 'complete', orderId: 'o1', version: 3 })).result, 'saved');
  const locked = await call({ action: 'address', orderId: 'o1', version: 4, address: delivery });
  assert.deepEqual([locked.result, locked.order.shipTo, locked.order.version], ['outdated', canada, 4]);
  assert.deepEqual(await call({ action: 'address', orderId: 'missing', version: 1, address: delivery }), { result: 'not_found' });
});

test('address correction refuses malformed US ZIPs without hiding older orders or changing their version', async () => {
  const historical = order('older', { contactSnapshot: { schema: 'dinkuskit.commerce.checkout-contact/v1', requirePhoneNumber: false, revision: null,
    contact: { email: 'shopper@example.com', delivery: { ...delivery, postalCode: '9001' } } } });
  const { call, kept, shop } = await store(historical);
  await saveMerchantStoreSettings(shop, { expectedRevision: null, storeCountry: 'US', shippingCountries: ['US', 'CA'] });
  const before = await kept.get('older');
  assert.equal((await call({ action: 'show', orderId: 'older' })).order.shipTo.postalCode, '9001');
  for (const postalCode of ['9002', '90001-12', '12345 AB']) {
    const refused = await call({ action: 'address', orderId: 'older', version: 1, address: { ...delivery, postalCode } });
    assert.equal(refused.result, 'invalid', postalCode);
    assert.equal(refused.order.version, 1);
    assert.deepEqual(await kept.get('older'), before);
  }
  for (const [index, postalCode] of ['90001', '90001-1234', '900011234'].entries()) {
    const version = index + 1;
    const saved = await call({ action: 'address', orderId: 'older', version, address: { ...delivery, postalCode } });
    assert.equal(saved.result, 'saved');
    assert.equal(saved.order.shipTo.postalCode, postalCode);
    assert.equal(saved.order.version, version + 1);
    assert.deepEqual((await kept.get('older')).paidOrder, historical);
  }
});

test('malformed requests are refused before anything changes', async () => {
  const { call, kept } = await store(order('o1'));
  const before = JSON.stringify([...kept.rows]);
  for (const input of [null, [], 'list', {}, { action: 'delete', orderId: 'o1' }, { action: 'list', status: 'shipped' }, { action: 'list', offset: -1 },
    { action: 'list', offset: 1.5 }, { action: 'list', offset: '50' }, { action: 'list', limit: 10 },
    { action: 'list', cursor: '' }, { action: 'list', cursor: 50 }, { action: 'list', cursor: null }, { action: 'list', cursor: '50' },
    { action: 'list', cursor: 'ord1_' }, { action: 'list', cursor: 'ord1_not!valid' }, { action: 'list', cursor: 'ord1_AAAAAAAA' },
    { action: 'list', cursor: 'ord1_' + Buffer.from(JSON.stringify([2, 'oldest', 'p', 'k'])).toString('base64url') },
    { action: 'list', cursor: 'ord1_' + Buffer.from(JSON.stringify([1, 'oldest', 'x', 'k'])).toString('base64url') },
    { action: 'list', cursor: 'ord1_' + Buffer.from(JSON.stringify([1, 'oldest', 'p', ''])).toString('base64url') },
    { action: 'list', cursor: 'ord1_' + 'A'.repeat(2044) },
    { action: 'list', order: 'recent' }, { action: 'list', order: 'desc' }, { action: 'list', order: 'asc' }, { action: 'list', order: 'NEWEST' },
    { action: 'list', order: 1 }, { action: 'list', order: null }, { action: 'list', order: ['newest'] }, { action: 'show', orderId: 'o1', order: 'newest' },
    { action: 'show' }, { action: 'show', orderId: '' },
    { action: 'show', orderId: 'x'.repeat(1025) }, { action: 'show', orderId: 'o1', version: 1 }, { action: 'complete', orderId: 'o1' },
    { action: 'complete', orderId: 'o1', version: 0 }, { action: 'complete', orderId: 'o1', version: '1' },
    // A misspelt field is refused rather than ignored, so tracking is never silently dropped.
    { action: 'complete', orderId: 'o1', version: 1, trackingNumber: 'T1' }, { action: 'reopen', orderId: 'o1', version: 1, carrier: 'USPS' },
    { action: 'address', orderId: 'o1', address: delivery }, { action: 'address', orderId: 'o1', version: 1, shipTo: delivery },
    { action: 'address', orderId: 'o1', version: 1, address: delivery, carrier: 'USPS' }]) {
    await assert.rejects(call(input), /Invalid orders request/, JSON.stringify(input));
  }
  assert.equal(JSON.stringify([...kept.rows]), before);
});

test('an action that is not its own plain name is refused, so a completed order is never reopened by mistake', async () => {
  const { call, kept } = await store(order('o1'));
  assert.equal((await call({ action: 'complete', orderId: 'o1', version: 1, carrier: 'UPS', tracking: '1Z1' })).result, 'saved');
  const before = JSON.stringify([...kept.rows]);
  // ["complete"] reads as "complete" when made into text, and "toString" or "__proto__" name what every object has.
  for (const action of [['complete'], ['address'], 'toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    await assert.rejects(call({ action, orderId: 'o1', version: 2, carrier: 'UPS', tracking: '1Z1' }), /Invalid orders request/, JSON.stringify(action));
  }
  assert.equal(JSON.stringify([...kept.rows]), before);
  assert.equal((await call({ action: 'show', orderId: 'o1' })).order.completed.tracking, '1Z1');
});

test('stopped orders return result "stopped" on complete and reopen, and show/list expose finance state', async () => {
  const { kept, call } = await store(
    order('o-paid'), order('o-part'), order('o-ref'), order('o-void'), order('o-disp'), order('o-done'),
  );
  const { createPaidOrderReceiver } = await import('../../../dist/features/orders/index.js');
  const receiver = createPaidOrderReceiver(kept);
  const fin = (state, seq, refunded = 0) => ({ state, captured: 100, refunded, lost: 0, review: [], seq });
  await receiver.finance('o-paid', fin('paid', 1));
  await receiver.finance('o-part', fin('partially_refunded', 2, 40));
  await receiver.finance('o-ref', fin('refunded', 2, 100));
  await receiver.finance('o-void', fin('voided', 2, 100));
  await receiver.finance('o-disp', fin('disputed', 2));
  await receiver.finance('o-done', fin('paid', 1));
  assert.equal((await call({ action: 'complete', orderId: 'o-done', version: 1, carrier: 'UPS', tracking: '1Z' })).result, 'saved');
  await receiver.finance('o-done', fin('refunded', 2, 100));

  for (const [id, state, status, version] of [
    ['o-paid', 'paid', 'processing', 1],
    ['o-part', 'partially_refunded', 'processing', 1],
    ['o-ref', 'refunded', 'processing', 2],
    ['o-void', 'voided', 'processing', 2],
    ['o-disp', 'disputed', 'processing', 2],
    ['o-done', 'refunded', 'completed', 2],
  ]) {
    const shown = (await call({ action: 'show', orderId: id })).order;
    assert.deepEqual([shown.status, shown.version, shown.finance.state], [status, version, state], id);
    assert.equal(Boolean(shown.completed), status === 'completed');
  }
  const listed = (await call({ action: 'list' })).orders;
  assert.deepEqual(
    listed.map(o => [o.orderId, o.status, o.version, o.finance.state, Boolean(o.completed)]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['o-disp', 'processing', 2, 'disputed', false],
      ['o-done', 'completed', 2, 'refunded', true],
      ['o-paid', 'processing', 1, 'paid', false],
      ['o-part', 'processing', 1, 'partially_refunded', false],
      ['o-ref', 'processing', 2, 'refunded', false],
      ['o-void', 'processing', 2, 'voided', false],
    ],
  );
  // complete on stopped returns { result: "stopped", order } with two-value status, even on stale version or invalid carrier.
  for (const id of ['o-ref', 'o-void', 'o-disp']) {
    const res = await call({ action: 'complete', orderId: id, version: 1, carrier: 'x'.repeat(65) });
    assert.equal(res.result, 'stopped');
    assert.equal(res.order.status, 'processing');
    assert.equal(res.order.version, 2);
    assert.equal(res.order.completed, null);
  }
  // partial refund still completes.
  assert.equal((await call({ action: 'complete', orderId: 'o-part', version: 1 })).result, 'saved');
  // reopen on post-completion refunded order returns { result: "stopped", order } without uncompleting.
  const reopened = await call({ action: 'reopen', orderId: 'o-done', version: 2 });
  assert.equal(reopened.result, 'stopped');
  assert.equal(reopened.order.status, 'completed');
  assert.equal(reopened.order.completed.tracking, '1Z');
});
