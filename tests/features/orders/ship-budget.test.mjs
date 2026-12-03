import test from 'node:test';
import assert from 'node:assert/strict';
import { createPaidOrderReceiver, ordersBlocks, syncShip } from '../../../dist/features/orders/index.js';
import { shipCatalogLookup } from '../../../dist/admin/index.js';
import { ordersMemory } from '../../helpers/orders-memory.mjs';

const usd = minor => ({ currency: 'USD', minor });
const delivery = { name: 'Fixture Shopper', line1: '1 Example Way', city: 'Testville', region: 'CA', postalCode: '00000', country: 'US' };
const WORKERS_FREE_QUERIES = 50;
const PAGE_BUDGET = 25;
const D1_ID_CHUNK = 80;

function tally() {
  return { on: false, n: 0, kinds: [], batches: [], add(kind) { if (!this.on) return; this.n += 1; this.kinds.push(kind); } };
}
function watch(collection, calls, label) {
  return new Proxy(collection, { get(target, prop, receiver) {
    const value = Reflect.get(target, prop, receiver);
    if (typeof value !== 'function') return value;
    return (...args) => { calls.add(label + '.' + String(prop)); return value.apply(target, args); };
  } });
}
function catalogStore(calls) {
  const records = new Map();
  return { records, async get(id) {
    calls.add('catalog.get');
    return structuredClone(records.get(id) ?? null);
  }, async getMany(ids) {
    calls.add('catalog.getMany');
    calls.batches.push([...ids]);
    if (ids.length > D1_ID_CHUNK) throw new Error('D1 bound parameters: ' + ids.length);
    const found = new Map();
    for (const id of ids) if (records.has(id)) found.set(id, structuredClone(records.get(id)));
    return found;
  } };
}
const physical = (itemId, weightOz) => ({ recordKind: 'catalog-item', itemId, fulfillment: 'physical',
  catalogData: { version: 1, items: { [itemId]: { weightOz } } } });
const line = (catalogItemId, name = catalogItemId) => ({ catalogItemId, quantity: 1, name, unitPrice: usd('100') });
const paid = (id, lines, extra = {}) => ({ schema: 'dinkuskit.commerce.paid-order/v1', orderId: id, receiptId: 'r-' + id, attemptId: 'a-' + id,
  paidAt: '2026-10-10T01:00:00Z', paymentId: 'pay-' + id, lines, total: usd('100'), mode: 'live',
  contactSnapshot: { schema: 'dinkuskit.commerce.checkout-contact/v1', requirePhoneNumber: false, revision: null,
    contact: { email: 'shopper@example.com', delivery } }, ...extra });
function ship() {
  const state = { sent: [] };
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === '/v1/labels') return Response.json([]);
    assert.equal(path, '/v1/orders');
    state.sent.push(JSON.parse(init.body));
    return Response.json({});
  };
  return { state, connection: { origin: 'https://ship.example.test/', site: 'synthetic-site', fetch, read: response => response.json(), credential: async () => 'synthetic-ship-pass' } };
}
async function keptOrders(calls, ...orders) {
  const ordersCollection = watch(ordersMemory(), calls, 'orders');
  const numbers = ordersMemory();
  const receiver = createPaidOrderReceiver(ordersCollection, numbers);
  for (const order of orders) assert.equal(await receiver.receive(order), 'stored');
  for (const [id, paidKey] of orders.map((order, index) => [order.orderId, `2026-10-10T0${index}:00:00.000Z ${order.orderId}`])) {
    const row = await ordersCollection.getVersioned(id);
    assert.equal((await ordersCollection.compareAndSet(id, row.revision, { ...row.value, paidKey })).applied, true);
  }
  return { orders: ordersCollection, ctx: { storage: { orders: ordersCollection, order_numbers: numbers } } };
}

test('a large paid order and its neighbor stay inside the Workers Free query budget when Orders opens', async () => {
  for (const count of [50, 100]) {
    const calls = tally();
    const catalog = catalogStore(calls);
    const ids = Array.from({ length: count }, (_, index) => 'item-' + String(index).padStart(3, '0'));
    for (const [index, id] of ids.entries()) catalog.records.set(id, physical(id, index + 1));
    catalog.records.set('solo', physical('solo', 3));
    const wide = paid('ord-wide', ids.map(id => line(id, 'Item ' + id)));
    const one = paid('ord-one', [line('solo', 'Solo')]);
    const { orders, ctx } = await keptOrders(calls, wide, one);
    const { state, connection } = ship();
    const open = () => ordersBlocks({ user: { role: 50 }, ui: { surface: 'admin-page' }, input: { type: 'page_load', page: '/orders' } }, ctx, {
      ship: () => syncShip(orders, connection, shipCatalogLookup(catalog)),
    });
    calls.on = true;
    const page = JSON.stringify(await open());
    assert.equal(calls.n <= PAGE_BUDGET, true, `${count}: ${calls.n} storage calls (${calls.kinds.join(', ')}) exceeds ${PAGE_BUDGET}; Workers Free allows ${WORKERS_FREE_QUERIES}`);
    assert.equal(calls.kinds.includes('catalog.get'), false, 'catalog was read one id at a time');
    assert.ok(calls.batches.every(batch => batch.length <= D1_ID_CHUNK && new Set(batch).size === batch.length));
    assert.deepEqual(calls.batches.map(batch => batch.length), count === 50 ? [50, 1] : [80, 20, 1]);
    assert.deepEqual(calls.batches[0], count === 50 ? ids : ids.slice(0, 80));
    assert.match(page, /#1001/);
    assert.match(page, /#1002/);
    assert.doesNotMatch(page, /Orders unavailable/);
    assert.deepEqual(state.sent.map(sent => [sent.orderId, sent.number, sent.version, sent.lines.length]), [['ord-wide', 1001, 1, count], ['ord-one', 1002, 1, 1]]);
    assert.deepEqual(state.sent[0].lines.map(sent => [sent.catalogItemId, sent.weightOz]), ids.map((id, index) => [id, index + 1]));
    assert.deepEqual(state.sent[1].lines, [{ catalogItemId: 'solo', name: 'Solo', quantity: 1, unitPrice: usd('100'), weightOz: 3 }]);
    assert.deepEqual([(await orders.get('ord-wide')).shipVersion, (await orders.get('ord-one')).shipVersion], [1, 1]);
    const sent = state.sent.length;
    calls.n = 0; calls.kinds = []; calls.batches = [];
    await open();
    assert.equal(state.sent.length, sent);
    assert.deepEqual(calls.kinds.filter(kind => kind.startsWith('catalog')), []);
    assert.deepEqual([(await orders.get('ord-wide')).shipVersion, (await orders.get('ord-one')).shipVersion], [1, 1]);
  }
});

test('variants that share a parent keep their own options and updated weights, and a missing item still ships', async () => {
  const calls = tally();
  const catalog = catalogStore(calls);
  const variantProduct = { schema: 'dinkuskit.commerce.product-variants/v1', productId: 'tee', revision: 1, defaultMemberId: 'tee',
    options: [{ optionId: 'size', label: 'Size', values: [{ valueId: 'm', label: 'M' }, { valueId: 'l', label: 'L' }, { valueId: 's', label: 'S' }, { valueId: 'pdf', label: 'PDF' }] }],
    members: [
      { catalogItemId: 'tee', selections: [{ optionId: 'size', valueId: 'm' }], fulfillment: 'physical' },
      { catalogItemId: 'tee-l', selections: [{ optionId: 'size', valueId: 'l' }], fulfillment: 'physical' },
      { catalogItemId: 'tee-s', selections: [{ optionId: 'size', valueId: 's' }], fulfillment: 'physical' },
      { catalogItemId: 'tee-pdf', selections: [{ optionId: 'size', valueId: 'pdf' }], fulfillment: 'digital' },
    ] };
  catalog.records.set('tee', { recordKind: 'catalog-item', itemId: 'tee', fulfillment: 'physical', variantProduct,
    catalogData: { version: 1, items: { 'tee-l': { weightOz: 8.25 }, 'tee-s': { weightOz: 4.5 } } } });
  const child = (itemId, valueId, fulfillment) => ({ recordKind: 'catalog-item', itemId, fulfillment, weightOz: 1, variantProductId: 'tee',
    variantFulfillment: fulfillment, variantSelections: [{ optionId: 'size', valueId }] });
  catalog.records.set('tee-l', child('tee-l', 'l', 'physical'));
  catalog.records.set('tee-s', child('tee-s', 's', 'physical'));
  catalog.records.set('tee-pdf', child('tee-pdf', 'pdf', 'digital'));
  catalog.records.set('orphan', { recordKind: 'catalog-item', itemId: 'orphan', fulfillment: 'physical', weightOz: 9, variantProductId: 'missing-parent',
    variantSelections: [{ optionId: 'size', valueId: 'm' }] });
  const chose = (catalogItemId, valueId, valueLabel, fulfillment = 'physical') => ({ schema: 'dinkuskit.commerce.checkout-variant-selection/v1', productId: 'tee', catalogItemId, fulfillment,
    selections: [{ optionId: 'size', optionLabel: 'Size', valueId, valueLabel }] });
  const order = paid('ord-tees', [line('tee-l', 'Wrong Turn Tee'), line('tee-s', 'Wrong Turn Tee'), line('tee-l', 'Wrong Turn Tee'), line('tee-pdf', 'Wrong Turn Tee'), line('gone', 'Gone Hat'), line('orphan', 'Orphan Tee')], {
    variantSelections: [chose('tee-l', 'l', 'L'), chose('tee-s', 's', 'S'), chose('tee-pdf', 'pdf', 'PDF', 'digital')],
  });
  const { orders } = await keptOrders(calls, order);
  const { state, connection } = ship();
  calls.on = true;
  await syncShip(orders, connection, shipCatalogLookup(catalog));
  assert.equal(calls.kinds.includes('catalog.get'), false);
  assert.deepEqual(calls.batches, [['tee-l', 'tee-s', 'gone', 'orphan'], ['tee', 'missing-parent']]);
  assert.deepEqual(state.sent[0].lines.map(sent => [sent.catalogItemId, sent.options, sent.weightOz]), [
    ['tee-l', 'Size: L', 8.25], ['tee-s', 'Size: S', 4.5], ['tee-l', 'Size: L', 8.25], ['gone', undefined, undefined], ['orphan', undefined, undefined],
  ]);
  assert.equal(state.sent[0].lines.some(sent => sent.catalogItemId === 'tee-pdf'), false);
  assert.equal((await orders.get('ord-tees')).shipVersion, 1);
});

test('a catalog adapter without getMany still resolves each item and its parent', async () => {
  const calls = tally();
  const catalog = catalogStore(calls);
  delete catalog.getMany;
  catalog.records.set('hat', physical('hat', 4.5));
  catalog.records.set('tee-l', { recordKind: 'catalog-item', itemId: 'tee-l', fulfillment: 'physical', weightOz: 1, variantProductId: 'tee',
    variantSelections: [{ optionId: 'size', valueId: 'l' }] });
  catalog.records.set('tee', { recordKind: 'catalog-item', itemId: 'tee', fulfillment: 'physical',
    variantProduct: { schema: 'dinkuskit.commerce.product-variants/v1', productId: 'tee', revision: 1, defaultMemberId: 'tee',
      options: [{ optionId: 'size', label: 'Size', values: [{ valueId: 'm', label: 'M' }, { valueId: 'l', label: 'L' }] }],
      members: [{ catalogItemId: 'tee', selections: [{ optionId: 'size', valueId: 'm' }], fulfillment: 'physical' },
        { catalogItemId: 'tee-l', selections: [{ optionId: 'size', valueId: 'l' }], fulfillment: 'physical' }] },
    catalogData: { version: 1, items: { 'tee-l': { weightOz: 6.5 } } } });
  const { orders } = await keptOrders(calls, paid('ord-hat', [line('hat', 'Hat'), line('tee-l', 'Tee'), line('gone', 'Gone')]));
  const { state, connection } = ship();
  calls.on = true;
  await syncShip(orders, connection, shipCatalogLookup(catalog));
  assert.equal(calls.kinds.includes('catalog.getMany'), false);
  assert.deepEqual(state.sent[0].lines.map(sent => [sent.catalogItemId, sent.weightOz]), [['hat', 4.5], ['tee-l', 6.5], ['gone', undefined]]);
});
