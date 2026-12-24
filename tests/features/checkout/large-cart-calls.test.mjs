// Large carts in the compiled Registry backend: every call the plugin makes over EmDash's real storage bridge counts
// against the 30 a sandboxed run may make, so a cart's cost must not grow with its lines (docs/contracts/host-seam.md).
import assert from 'node:assert/strict';
import test from 'node:test';
import { PluginStorageRepository } from 'emdash';
import { addCatalogVariantOption, createCatalogItem, saveCatalogProductPrices, setCatalogProductOnSale } from '../../../dist/features/catalog/kernel/index.js';
import { COMMERCE_REGISTRY_RUNTIME_ID } from '../../../dist/features/checkout/index.js';
import { ADDONS_DOOR, runtimeFixture } from './registry-runtime.mjs';

const CART = 'checkout/guest/cart';
/** The sandbox's 30, less the two the scheduler registration takes on an isolate's first call. */
const ROOM = 30 - 2;
const contact = { email: 'shopper@example.test', billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' } };
const range = count => Array.from({ length: count }, (_, i) => i);
/** Catalog writes prove the Registry's own unique indexes. */
const made = id => ({ createId: () => id, collection: 'catalog_items', pluginId: COMMERCE_REGISTRY_RUNTIME_ID });
const pad = i => String(i).padStart(3, '0');

async function store(t) {
  const state = await runtimeFixture({ seed: false });
  t.after(() => state.close());
  const { catalog_items: catalog, catalog_prices: prices, catalog_manual_availability: availability, managed_sku_claims: claims } = state.collections;
  const storage = { catalog, prices, availability, claims };
  const price = async (catalogItemId, regular, stockStatus = 'in-stock') => {
    const item = await catalog.get(catalogItemId), { revision } = await catalog.getVersioned(item.variantProductId ?? catalogItemId);
    await saveCatalogProductPrices(storage, { catalogItemId, regular, sale: '', stockStatus, expectedRevision: 'catalog:' + revision });
  };
  /** A product as the admin saves it now: its price and availability are kept on the product itself. */
  const simple = async (id, regular) => {
    await createCatalogItem(catalog, { commandId: 'make-' + id, name: 'Product ' + id, sku: 'SKU-' + id, fulfillment: 'digital' }, made(id));
    await price(id, regular);
  };
  /** A product as earlier versions saved it: its price and availability are records of their own. */
  const older = async (id, minor) => {
    await createCatalogItem(catalog, { commandId: 'make-' + id, name: 'Product ' + id, sku: 'SKU-' + id, fulfillment: 'digital' }, made(id));
    await prices.put(id, { recordKind: 'catalog-price', recordId: id, catalogItemId: id, regular: { currency: 'USD', minor } });
    await availability.put(id, { recordKind: 'catalog-manual-availability', recordId: id, catalogItemId: id, status: 'in-stock' });
  };
  /** A product with a Small (the product's own record) and a Large. */
  const sized = async (id, small, large) => {
    await createCatalogItem(catalog, { commandId: 'make-' + id, name: 'Product ' + id, sku: 'SKU-' + id, fulfillment: 'digital' }, made(id));
    await addCatalogVariantOption(storage, { productId: id, optionId: 'size', optionLabel: 'Size', values: [
      { valueId: 's', label: 'Small', member: { catalogItemId: id, fulfillment: 'digital' } },
      { valueId: 'l', label: 'Large', member: { commandId: `make-${id}-l`, name: 'Product ' + id, sku: `SKU-${id}-L`, fulfillment: 'digital' } },
    ] }, made(id + '-l'));
    await price(id, small);
    await price(id + '-l', large);
  };
  const shopper = async () => (await state.call('checkout/guest/prepare')).capability.capability;
  /** Writes the cart, reads it back and starts checkout, counting what each really sent over the bridge. */
  const buy = async lines => {
    const key = await shopper(), spent = {};
    const run = async (name, route, input) => {
      const { answer, calls } = await state.bridgeCalls(() => state.call(route, input, key));
      spent[name] = calls.length;
      return answer;
    };
    const wrote = await run('write', CART, { version: null, lines });
    const read = await run('read', CART, {});
    const started = await run('start', ADDONS_DOOR, { contact, ...(read.reviewToken ? { reviewToken: read.reviewToken } : {}) });
    return { wrote, read, started, spent };
  };
  return { ...state, storage, price, simple, older, sized, shopper, buy };
}

const KINDS = {
  'simple products': { make: (s, i) => s.simple('p' + pad(i), String(10 + i)), line: i => ({ catalogItemId: 'p' + pad(i), quantity: 1 }), minor: i => (10 + i) * 100 },
  'products saved by earlier versions': { make: (s, i) => s.older('p' + pad(i), String(1000 + i * 100)), line: i => ({ catalogItemId: 'p' + pad(i), quantity: 1 }), minor: i => (10 + i) * 100 },
  'variants, each of its own product': { make: (s, i) => s.sized('p' + pad(i), '5', String(10 + i)), line: i => ({ catalogItemId: `p${pad(i)}-l`, quantity: 1 }), minor: i => (10 + i) * 100 },
  'variants named by their options': { make: (s, i) => s.sized('p' + pad(i), '5', String(10 + i)), line: i => ({ productId: 'p' + pad(i), options: { Size: 'Large' }, quantity: 1 }), minor: i => (10 + i) * 100 },
};
for (const [kind, { make, line, minor }] of Object.entries(KINDS)) {
  test(`a cart of up to 100 ${kind} is written, read and checked out within the sandbox's calls`, async t => {
    const s = await store(t), costs = {};
    for (const i of range(100)) await make(s, i);
    for (const size of [1, 12, 13, 24, 25, 50, 100]) {
      const { wrote, read, started, spent } = await s.buy(range(size).map(line));
      assert.equal(wrote.ok, true, JSON.stringify(wrote).slice(0, 300));
      assert.equal(wrote.cart.lines.length, size);
      assert.deepEqual(read.cart, wrote.cart);
      assert.ok(wrote.reviewToken);
      assert.equal(read.reviewToken, wrote.reviewToken);
      assert.equal(started.ok, true, JSON.stringify(started).slice(0, 300));
      assert.equal(started.checkout.total.minor, String(range(size).reduce((sum, i) => sum + minor(i), 0)));
      costs[size] = spent;
    }
    t.diagnostic(`${kind}: ${JSON.stringify(costs)}`);
    for (const [size, spent] of Object.entries(costs)) for (const [name, calls] of Object.entries(spent)) {
      assert.ok(calls <= ROOM, `${name} of ${size} lines made ${calls} calls`);
    }
    // The cost does not depend on how many lines the cart has.
    assert.deepEqual(costs[100], costs[13]);
  });
}

test('one line that cannot be sold refuses the whole large cart, and the saved cart stays as it was', async t => {
  const s = await store(t);
  for (const i of range(30)) await s.sized('p' + pad(i), '5', '10');
  const lines = range(30).map(i => ({ catalogItemId: `p${pad(i)}-l`, quantity: 1 }));
  const key = await s.shopper();
  const saved = await s.call(CART, { version: null, lines: lines.slice(0, 2) }, key);
  assert.equal(saved.ok, true);
  const refused = async (why, next = lines) => {
    const { answer, calls } = await s.bridgeCalls(() => s.call(CART, { version: saved.cart.version, lines: next }, key));
    assert.equal(answer.error?.code, 'PRODUCT_UNAVAILABLE', why);
    assert.ok(calls.length <= ROOM, `${why}: ${calls.length} calls`);
    assert.deepEqual((await s.call(CART, {}, key)).cart, saved.cart, why);
  };
  await refused('no such product', [...lines, { catalogItemId: 'nope', quantity: 1 }]);
  await refused('no such option', [...lines, { productId: 'p000', options: { Size: 'Huge' }, quantity: 1 }]);
  await s.price('p029-l', '10', 'out-of-stock');
  await refused('sold out');
  await s.price('p029-l', '');
  await refused('no price');
  await s.price('p029-l', '10');
  await setCatalogProductOnSale(s.storage.catalog, { catalogItemId: 'p029', onSale: false });
  await refused('its product is a Draft');
  await setCatalogProductOnSale(s.storage.catalog, { catalogItemId: 'p029', onSale: true });
  const written = await s.call(CART, { version: saved.cart.version, lines }, key);
  assert.equal(written.cart?.lines.length, 30, JSON.stringify(written).slice(0, 300));
});

test('nothing read for one request is kept for the next, or for another store', async t => {
  const s = await store(t), other = await store(t);
  for (const i of range(30)) { await s.simple('p' + pad(i), '10'); await other.simple('p' + pad(i), '20'); }
  const lines = range(30).map(i => ({ catalogItemId: 'p' + pad(i), quantity: 1 }));
  assert.equal((await s.buy(lines)).started.checkout.total.minor, '30000');
  assert.equal((await other.buy(lines)).started.checkout.total.minor, '60000');

  // A price changed after the shopper last saw the cart: the next read reviews the new price, and the old review is refused.
  const key = await s.shopper(), wrote = await s.call(CART, { version: null, lines }, key);
  await s.price('p007', '15');
  const read = await s.call(CART, {}, key);
  assert.notEqual(read.reviewToken, wrote.reviewToken);
  assert.equal((await s.call(ADDONS_DOOR, { contact, reviewToken: wrote.reviewToken }, key)).error.code, 'REVIEWED_CART_MISMATCH');
  // Sold out since: checkout refuses. Back in stock: it sells at the new price.
  await s.price('p008', '10', 'out-of-stock');
  assert.equal((await s.call(ADDONS_DOOR, { contact }, key)).error.code, 'PRODUCT_UNAVAILABLE');
  await s.price('p008', '10');
  assert.equal((await s.call(ADDONS_DOOR, { contact, reviewToken: read.reviewToken }, key)).checkout.total.minor, '30500');
  assert.equal((await other.buy(lines)).started.checkout.total.minor, '60000');
});

test('when batched reads fail, a cart is still priced from single reads', async t => {
  const s = await store(t);
  for (const i of range(3)) await s.sized('p' + pad(i), '5', String(10 + i));
  const batched = t.mock.method(PluginStorageRepository.prototype, 'getMany', async () => { throw new Error('synthetic batch failure'); });
  const { wrote, started } = await s.buy(range(3).map(i => ({ productId: 'p' + pad(i), options: { Size: 'Large' }, quantity: 1 })));
  assert.ok(batched.mock.callCount() > 0);
  assert.equal(wrote.ok, true, JSON.stringify(wrote));
  assert.equal(started.checkout.total.minor, '3300');
});
