// This SDK uses one workerd port; keep the readiness and service cases in one test process.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, mkdir, writeFile, copyFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildPlugin } from '@emdash-cms/plugin-cli';
import { PluginStorageRepository } from 'emdash';
import { resolveCatalogItemPrice } from '../../dist/features/catalog/index.js';
import { resolveStorefrontAvailability } from '../../dist/features/storefront-availability/index.js';
import { saveMerchantStoreSettings } from '../../dist/features/store-settings/index.js';
import {
  INTERNAL_TARGET_BYTES,
  REGISTRY_FILE_CEILING_BYTES,
  RESERVE_EXCEPTION_ENV,
  inspectExtractedRegistryArtifact,
  readPackagePluginIdentity,
} from '../../scripts/repo-contract.mjs';
import { stageRegistryListing } from '../../scripts/stage-registry-listing.mjs';
import { syntheticDelivery } from '../features/checkout/fixture.mjs';
import { releaseFixtureEnv } from '../helpers/release-env.mjs';
import {
  ADDONS_DOOR,
  BINDING_REF,
  FREE_RATE,
  HOST_BINDING,
  HOST_DOOR,
  MONEY_DOOR,
  SESSION_DOOR,
  SITE,
  flatRate,
  runtimeFixture,
  signedEvent,
} from '../features/checkout/registry-runtime.mjs';
import {
  BACKGROUND_CHECK_REGISTER_BUDGET_MS,
  COMMERCE_CHECKOUT_WAKES_TASK,
  COMMERCE_REGISTRY_RUNTIME_ID,
} from '../../dist/features/checkout/index.js';

const PREPARE = 'checkout/guest/prepare', START = 'checkout/guest/start', STATUS = 'checkout/guest/status';
const basket = { contact: { email: 'shopper@example.test', billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' } }, lines: [{ catalogItemId: 'hat', quantity: 1 }] };

// Checkout schedules nothing of its own: the site scheduler holds only the one-minute background
// check, which the first request registers when switching on did not.
const BACKGROUND_CHECK = [COMMERCE_REGISTRY_RUNTIME_ID, COMMERCE_CHECKOUT_WAKES_TASK, '* * * * *', 1];
function assertOnlyBackgroundCheck(state) {
  assert.deepEqual(state.cronTasks().map(row => Object.values(row)), [BACKGROUND_CHECK]);
}

/** The seeded hat is digital; these make it physical and send the delivery address it then needs. */
const physicalBasket = { ...basket, contact: { ...basket.contact, delivery: syntheticDelivery } };
async function shipHat(state) {
  const hat = await state.collections.catalog_items.get('hat');
  await state.collections.catalog_items.put('hat', { ...hat, fulfillment: 'physical' });
  await saveMerchantStoreSettings(state.settings, { expectedRevision: null, storeCountry: 'US' });
}
async function start(state, input = basket) {
  const prepared = await state.invoke(PREPARE);
  assert.equal(prepared.ok, true);
  const token = prepared.capability.capability;
  return { token, result: await state.invoke(START, input, token) };
}

const productPanelUi = entryId => ({ surface: 'content-editor-panel', locale: 'en', direction: 'ltr', extensionId: 'product', entry: { collection: 'products', id: entryId, locale: null, version: 1 } });

test('the compiled runtime asks for no network access, and with nothing set up it admits a shopper and takes no payment', async t => {
  const state = await runtimeFixture({ binding: null, keyRing: null, shippingRate: null });
  t.after(() => state.close());
  assert.equal(state.manifest.id, COMMERCE_REGISTRY_RUNTIME_ID);
  assert.deepEqual(state.artifact.capabilities, ['content:read', 'hooks.content-policy:register', 'media:read', 'hooks.email-events:register']);
  assert.deepEqual(state.artifact.allowedHosts, []);
  assert.equal((await state.invokeReadiness()).status, 'unavailable');
  const { result } = await start(state);
  assert.equal(result.error.code, 'PAYMENTS_UNAVAILABLE');
  await state.plugin.invokeHook('cron', { name: COMMERCE_CHECKOUT_WAKES_TASK });
  assert.equal(state.counts.network, 0);
  assertOnlyBackgroundCheck(state);
  assert.deepEqual((await state.cartRecords()).flatMap(record => record.attempts), []);
});

test('EmDash 1.5 SDK storage preserves checkout records across runtime restart without reseed', async t => {
  const directory = await mkdtemp('/tmp/commerce-emdash-1-2-restart-');
  const databasePath = join(directory, 'runtime.db');
  t.after(() => rm(directory, { recursive: true, force: true }));

  const first = await runtimeFixture({ databasePath });
  const { token } = await (async () => {
    const started = await start(first);
    assert.equal(started.result.ok, true);
    first.setPaid();
    const paid = await first.invoke(STATUS, {}, started.token);
    assert.equal(paid.checkout.state, 'paid');
    return started;
  })().finally(() => first.close());

  const restarted = await runtimeFixture({
    binding: null,
    keyRing: null,
    shippingRate: null,
    databasePath,
    seed: false,
  });
  t.after(() => restarted.close());
  const replay = await restarted.invoke(STATUS, {}, token);
  assert.equal(replay.ok, true);
  assert.equal(replay.checkout.state, 'paid');
  assert.equal(replay.checkout.order.total.minor, '250');
  assert.equal((await restarted.collections.catalog_items.get('hat')).sku, 'HAT');
  const persistedAttempt = (await restarted.cartRecords())[0].attempts[0];
  assert.equal(persistedAttempt.order.orderId, replay.checkout.order.orderId);
  assert.equal(persistedAttempt.order.total.minor, replay.checkout.order.total.minor);
});

// commerce-addons-door-20261124: Commerce carries no coupon code; the store's own code hands add-on answers to one private door.
const ADDONS = ADDONS_DOOR;
const answer = (off = '100', extra = {}) => ({ from: 'dinkus-coupons', ref: 'hold-1', codes: ['SAVE10'], lines: [{ item: 'hat', price: '250', qty: 1, off }], ...extra });

test('compiled Registry runtime ships no coupon code, and the public start refuses coupon codes and add-on answers', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  assert.equal(Object.hasOwn(state.artifact.storage, 'coupons'), false);
  assert.equal(state.artifact.admin.pages.some(page => page.path === '/coupons'), false);
  const backend = await readFile(new URL('../../dist/sandbox/plugin.mjs', import.meta.url), 'utf8');
  for (const marker of ['COUPON_UNAVAILABLE', 'couponCode', '/quotes', '/redemptions', 'coupons:checkout']) {
    assert.equal(backend.includes(marker), false, marker);
  }
  const prepared = await state.invoke(PREPARE);
  const token = prepared.capability.capability;
  for (const extra of [{ couponCode: 'SAVE10' }, { addons: [answer()] }]) {
    const rejected = await state.invoke(START, { ...basket, ...extra }, token);
    assert.equal(rejected.error.code, 'INVALID_CART');
  }
  assert.deepEqual((await state.cartRecords()).flatMap(record => record.attempts), []);
  assert.equal(state.requests.length, 0);
});

test('the add-ons door prices checkout with an add-on answer, and the order and its paid news keep the codes', async t => {
  let paymentTime;
  const state = await runtimeFixture({ paymentSessionNow: () => paymentTime ??= Math.floor(Date.now() / 1000) });
  t.after(() => state.close());
  const prepared = await state.invoke(PREPARE);
  const token = prepared.capability.capability;
  const { lines, contact } = basket;
  assert.equal((await state.invoke('checkout/guest/cart', { lines, version: null }, token)).ok, true);
  // A price the add-on did not see (the catalog changed since the store asked) is contention: the store asks again.
  assert.equal((await state.invoke(ADDONS, { contact, addons: [{ ...answer(), lines: [{ item: 'hat', price: '249', qty: 1, off: '100' }] }] }, token)).error.code, 'CONTENTION');
  // So is a quantity it did not see (the cart changed since the store asked): an amount off for two hats never lands on one.
  assert.equal((await state.invoke(ADDONS, { contact, addons: [{ ...answer(), lines: [{ item: 'hat', price: '250', qty: 2, off: '100' }] }] }, token)).error.code, 'CONTENTION');
  // Nothing malformed or out of bounds prices a checkout.
  for (const bad of [[], [answer('251')], [answer('1.5')], [answer('100', { ship: 'half' })], [answer('100', { tax: '1' })],
    [answer('100', { codes: Array(7).fill('X') })], [answer('100', { from: '' })], [answer(), answer()], [answer('100', { lines: [] })],
    [answer('100', { lines: [{ item: 'hat', price: '250', qty: 1, off: '1', extra: 1 }] })], [answer('1000000001')], null,
    // Only printable ASCII, and at most 1,500 characters of from, ref and codes in all, so the paid news fits the courier's 8 KB.
    [answer('100', { ref: 'h\u00e9' })], [answer('100', { codes: ['SAVE 10'] })],
    ['a', 'b', 'c', 'd'].map(from => answer('0', { from, ref: 'r'.repeat(200), codes: Array(6).fill('C'.repeat(64)) }))]) {
    assert.notEqual((await state.invoke(ADDONS, { contact, addons: bad }, token)).ok, true, JSON.stringify(bad));
  }
  assert.deepEqual((await state.cartRecords()).flatMap(record => record.attempts), []);
  assert.equal(state.requests.length, 0);

  const started = await state.invoke(ADDONS, { contact, addons: [answer('100')] }, token);
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(state.requests.length, 1);
  const pricing = state.requests[0].pricing;
  assert.deepEqual([pricing.merchandiseSubtotal.minor, pricing.couponDiscount.minor, pricing.netMerchandise.minor, pricing.finalTotal.minor], ['250', '100', '150', '150']);
  assert.deepEqual(pricing.lines.map(line => [line.discount.minor, line.netAmount.minor]), [['100', '150']]);
  assert.equal(Object.hasOwn(pricing, 'coupon'), false);
  assert.equal(state.requests[0].total.minor, '150');
  assert.equal(started.checkout.pricing.couponDiscount.minor, '100');
  assert.equal('tax' in started.checkout.pricing, false);
  // While its payment is open, the checkout keeps its add-ons: other codes are refused, the same codes replay it.
  assert.equal((await state.invoke(ADDONS, { contact, addons: [{ ...answer(), codes: ['OTHER'] }] }, token)).error.code, 'CHECKOUT_FROZEN');
  assert.equal((await state.invoke(START, { contact }, token)).error.code, 'CHECKOUT_FROZEN');
  // Replaying the same add-ons after the first second must not change the Payments session.
  const [initial] = (await state.cartRecords())[0].attempts;
  paymentTime = initial.session.createdAt + 1;
  const replayed = await state.invoke(ADDONS, { contact, addons: [answer('100')] }, token);
  assert.equal(replayed.ok, true, replayed.error?.code);
  assert.equal(replayed.checkout.attemptId, started.checkout.attemptId);
  assert.equal(replayed.checkout.redirectUrl, started.checkout.redirectUrl);
  assert.equal(state.requests.length, 1);
  // The lock handed back is the one frozen at first, and attaching the same session again writes nothing.
  assert.deepEqual(replayed.lock.payment, state.requests[0]);
  assert.equal((await state.door(SESSION_DOOR, { orderId: replayed.lock.orderId, lockVersion: 1, outcome: 'open', session: initial.session })).phase, 'paying');
  assert.deepEqual((await state.cartRecords())[0].attempts, [initial]);
  state.setPaid();
  const paid = await state.invoke(STATUS, {}, token);
  assert.equal(paid.checkout.state, 'paid');
  assert.equal(paid.checkout.order.total.minor, '150');
  assert.equal('tax' in paid.checkout.pricing, false);
  assert.equal('tax' in paid.checkout.order.pricing, false);
  const order = (await state.cartRecords())[0].attempts[0].order;
  assert.deepEqual(order.addons, [{ from: 'dinkus-coupons', ref: 'hold-1', codes: ['SAVE10'] }]);
  const kept = await state.collections.orders.get(order.orderId);
  assert.deepEqual(kept.paidOrder.addons, order.addons);
});

test('an add-on answer can make shipping free, and a fully discounted order is paid without Payments', async t => {
  const state = await runtimeFixture({ shippingRate: flatRate('500') });
  t.after(() => state.close());
  await shipHat(state);
  const contact = physicalBasket.contact;
  const shopper = async () => {
    const token = (await state.invoke(PREPARE)).capability.capability;
    assert.equal((await state.invoke('checkout/guest/cart', { lines: basket.lines, version: null }, token)).ok, true);
    return token;
  };
  const shipped = await state.invoke(ADDONS, { contact, addons: [answer('0', { ship: 'free', codes: ['FREESHIP'] })] }, await shopper());
  assert.equal(shipped.ok, true, JSON.stringify(shipped));
  assert.deepEqual(state.requests[0].pricing.shipping, { configurationId: 'store-rate', revision: 1, mode: 'free', charge: { currency: 'USD', minor: '0' } });
  assert.equal(state.requests[0].total.minor, '250');
  // Two add-ons' amounts add up on the line; all of it off and free shipping leaves nothing to pay.
  const token = await shopper();
  const free = await state.invoke(ADDONS, { contact, addons: [answer('200', { ship: 'free' }), { from: 'another-addon', lines: [{ item: 'hat', price: '250', qty: 1, off: '50' }] }] }, token);
  assert.equal(free.checkout.state, 'paid', JSON.stringify(free));
  assert.equal(free.checkout.order.total.minor, '0');
  assert.equal(state.requests.length, 1);
  // More than the line costs, together, is refused.
  const over = await state.invoke(ADDONS, { contact, addons: [answer('200'), { from: 'another-addon', lines: [{ item: 'hat', price: '250', qty: 1, off: '51' }] }] }, await shopper());
  assert.equal(over.ok, false);
});

// dinkuskit/tax ledger shared-addons-door: Tax answers through the same door; Commerce takes the coupon off first, then taxes
// each line and shipping at Tax's rates, rounding each once, halves up (round-per-line-half-up), and Payments gets the tax.
test('the add-ons door taxes a couponed checkout after the discount, for the address Tax priced', async t => {
  const state = await runtimeFixture({ shippingRate: flatRate('500') });
  t.after(() => state.close());
  await shipHat(state);
  const contact = physicalBasket.contact;
  const token = (await state.invoke(PREPARE)).capability.capability;
  assert.equal((await state.invoke('checkout/guest/cart', { lines: basket.lines, version: null }, token)).ok, true);
  const to = ['1 Example Way', '', 'Testville', 'CA', '00000', 'US'].join('\n');
  const tax = (extra = {}) => ({ from: 'dinkus-tax', ref: 'tax-1', to, shipRate: '92500', lines: [{ item: 'hat', price: '250', qty: 1, off: '0', rate: '92500' }], ...extra });
  // Priced for the billing address, not where the hat ships: the store asks Tax again.
  const billing = ['9 Billing Way', '', 'Billtown', '', '00009', 'US'].join('\n');
  assert.equal((await state.invoke(ADDONS, { contact, addons: [answer('100'), tax({ to: billing })] }, token)).error.code, 'CONTENTION');
  for (const bad of [[tax({ shipRate: '9.25' })], [tax({ lines: [{ item: 'hat', price: '250', qty: 1, off: '0' }] })], [answer('100', { shipRate: '92500' })]]) {
    assert.notEqual((await state.invoke(ADDONS, { contact, addons: bad }, token)).ok, true, JSON.stringify(bad));
  }
  assert.equal(state.requests.length, 0);
  const started = await state.invoke(ADDONS, { contact, addons: [answer('100'), tax()] }, token);
  assert.equal(started.ok, true, JSON.stringify(started));
  // $2.50 less $1.00 off is $1.50: 9.25% is 13.875¢, so 14¢. Shipping $5.00: 46.25¢, so 46¢. $1.50 + $5.00 + 60¢ = $7.10.
  const pricing = state.requests[0].pricing;
  assert.deepEqual(pricing.lines.map(line => [line.netAmount.minor, line.tax.minor]), [['150', '14']]);
  assert.deepEqual([pricing.tax.minor, pricing.finalTotal.minor, state.requests[0].total.minor], ['60', '710', '710']);
  assert.deepEqual([started.checkout.pricing.tax.minor, started.checkout.pricing.finalTotal.minor], ['60', '710']);
  state.setPaid();
  const paid = await state.invoke(STATUS, {}, token);
  assert.deepEqual([paid.checkout.pricing.tax.minor, paid.checkout.order.pricing.tax.minor, paid.checkout.order.total.minor], ['60', '60', '710']);
  const order = (await state.cartRecords())[0].attempts[0].order;
  // The order keeps Tax's id and reference, never the address or the rates.
  assert.deepEqual(order.addons, [{ from: 'dinkus-coupons', ref: 'hold-1', codes: ['SAVE10'] }, { from: 'dinkus-tax', ref: 'tax-1' }]);
  assert.equal((await state.collections.orders.get(order.orderId)).paidOrder.pricing.tax.minor, '60');

  // An explicit $0.00 tax answer still preserves tax: { currency: 'USD', minor: '0' } on receipt projections.
  const zeroToken = (await state.invoke(PREPARE)).capability.capability;
  assert.equal((await state.invoke('checkout/guest/cart', { lines: basket.lines, version: null }, zeroToken)).ok, true);
  const zeroTax = { from: 'dinkus-tax', ref: 'tax-zero', to, shipRate: '0', lines: [{ item: 'hat', price: '250', qty: 1, off: '0', rate: '0' }] };
  const zeroStarted = await state.invoke(ADDONS, { contact, addons: [zeroTax] }, zeroToken);
  assert.equal(zeroStarted.ok, true, JSON.stringify(zeroStarted));
  assert.deepEqual(zeroStarted.checkout.pricing.tax, { currency: 'USD', minor: '0' });
  state.setPaid();
  const zeroPaid = await state.invoke(STATUS, {}, zeroToken);
  assert.deepEqual(zeroPaid.checkout.pricing.tax, { currency: 'USD', minor: '0' });
  assert.deepEqual(zeroPaid.checkout.order.pricing.tax, { currency: 'USD', minor: '0' });
});

const zeroPrice = { recordKind: 'catalog-price', recordId: 'hat', catalogItemId: 'hat', regular: { currency: 'USD', minor: '0' } };

test('actual compiled default workerd zero-priced cart writes one payment-free order', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  await state.collections.catalog_prices.put('hat', zeroPrice);
  const { token, result } = await start(state);
  assert.equal(result.ok, true);
  assert.equal(result.checkout.state, 'paid');
  assert.equal(result.checkout.order.total.minor, '0');
  const stored = (await state.cartRecords())[0].attempts[0];
  assert.equal(Object.hasOwn(stored.order, 'paymentId'), false);
  assert.equal(stored.session, undefined);
  assert.equal(state.requests.length, 0);
  const repeat = await state.invoke(STATUS, {}, token);
  // A cart read adds where Orders has the order now (commerce-guest-order-status-20261115); the receipt is the same.
  const { status, completed, number, ...receipt } = repeat.checkout.order;
  assert.deepEqual({ status, completed, number }, { status: 'processing', completed: null, number: 1001 });
  assert.deepEqual(receipt, result.checkout.order);
  assert.equal(state.counts.network, 0);
  assertOnlyBackgroundCheck(state);
});

test('compiled zero-priced merchandise with positive shipping still uses Payments', async t => {
  const state = await runtimeFixture({ shippingRate: flatRate('50') });
  t.after(() => state.close());
  await state.collections.catalog_prices.put('hat', zeroPrice);
  await shipHat(state);
  const { result } = await start(state, physicalBasket);
  assert.equal(result.ok, true);
  assert.equal(result.checkout.pricing.netMerchandise.minor, '0');
  assert.equal(result.checkout.total.minor, '50');
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].total.minor, '50');
  assert.equal((await state.cartRecords())[0].attempts[0].order, undefined);
});

// checkout-digital-only-no-shipping-20261031 (issue 235).
test('compiled digital-only basket pays no flat shipping and Payments gets no shipping charge', async t => {
  const state = await runtimeFixture({ shippingRate: flatRate('600', { revision: 2 }) });
  t.after(() => state.close());
  const { result } = await start(state);
  assert.equal(result.ok, true);
  assert.equal(result.checkout.total.minor, '250');
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].total.minor, '250');
  // The store's flat configuration is not read for it (issue 302), so its id is not the one frozen.
  assert.deepEqual(state.requests[0].pricing.shipping, { configurationId: 'not-shipped', revision: 1, mode: 'free',
    charge: { currency: 'USD', minor: '0' } });
});

test('EmDash 1.5 original storage shares admin prices, storefront helpers and canonical checkout', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  const prepared = await state.invoke(PREPARE);
  assert.equal(prepared.ok, true);
  // Invoke the compiled admin handler on its original owner storage. Actual
  // HTTP admin authorization is separately exercised by the browser suite.
  const saved = await state.plugin.invokeRoute('product-panel', {
    type: 'form_submit', action_id: 'save:hat',
    values: { regular: '4.00', sale: '3.00', stockStatus: 'in-stock' },
  }, { url: `${SITE}/_emdash/api/content/products/page-hat/plugin-extensions/${state.manifest.id}/panel/product`, method: 'POST', ui: productPanelUi('page-hat') });
  assert.equal(saved.toast.type, 'success');
  const c = state.collections;
  const price = await resolveCatalogItemPrice(c.catalog_prices, 'hat', c.catalog_items);
  assert.deepEqual(price.customerPays, { currency: 'USD', minor: '300' });
  const availability = await resolveStorefrontAvailability({
    catalog: c.catalog_items, prices: c.catalog_prices,
    manualAvailability: c.catalog_manual_availability,
    backorderPolicies: c.catalog_backorder_policies,
    configurations: c.store_inventory_configurations,
    settings: c.storefront_availability_settings,
    listing: c.storefront_out_of_stock_listing,
  }, { catalogItemId: 'hat' });
  assert.equal(availability.sellable, true);
  const token = prepared.capability.capability;
  const started = await state.invoke(START, basket, token);
  assert.equal(started.ok, true);
  assert.deepEqual(started.checkout.total, price.customerPays);
  assert.deepEqual(state.requests[0].total, price.customerPays);
  state.setPaid();
  const paid = await state.invoke(STATUS, {}, token);
  assert.equal(paid.checkout.state, 'paid');
  assert.deepEqual(paid.checkout.order.total, price.customerPays);
});

test('public installed catalog reads an admin-created product, feed eligibility and canonical order', async t => {
  const directory = await mkdtemp('/tmp/commerce-public-catalog-restart-');
  const databasePath = join(directory, 'runtime.db');
  let state = await runtimeFixture({ seed: false, databasePath });
  t.after(async () => { await state.close(); await rm(directory, { recursive: true, force: true }); });
  // Products are made from their page's Dinkus Commerce panel and go on sale when the store publishes that page.
  const admin = input => state.plugin.invokeRoute('product-panel', input, { url: `${SITE}/_emdash/api/content/products/page-public-hat/plugin-extensions/${state.manifest.id}/panel/product`, method: 'POST', ui: productPanelUi('page-public-hat') });
  state.savePage('page-public-hat', 'Public Hat');
  const created = await admin({ type: 'form_submit', action_id: 'sell', values: { sku: 'PUBLIC-HAT' } });
  assert.equal(created.toast.type, 'success');
  const products = (await state.collections.catalog_items.query()).items.filter(row => row.data.recordKind === 'catalog-item');
  assert.equal(products.length, 1);
  const id = products[0].id;
  assert.equal(created.patch, undefined, 'the page is never patched; Commerce holds its link');
  // The publish check sends the page alone, and Commerce finds the product it links.
  assert.deepEqual(await state.plugin.invokeRoute('catalog-items/set-on-sale', { entryId: 'page-public-hat', onSale: true },
    { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/catalog-items/set-on-sale`, method: 'POST' }), { changed: true });
  assert.equal((await admin({ type: 'form_submit', action_id: 'save:' + id, values: { regular: '4.00', sale: '3.00', stockStatus: 'in-stock' } })).toast.type, 'success');
  const publicList = () => state.plugin.invokeRoute('catalog/public', {}, { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/catalog/public`, method: 'GET' });
  const publicItem = (query = `itemId=${id}`) => state.plugin.invokeRoute('catalog/public/item', {}, { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/catalog/public/item?${query}`, method: 'GET' });
  const catalog = await publicList();
  // Add price and stock makes a physical product, which carries its one-member variant group.
  const { variants } = catalog.products[0] ?? {};
  assert.deepEqual(variants?.members.map(member => [member.catalogItemId, member.fulfillment, member.onSale]), [[id, 'physical', true]]);
  // A 3.00 sale under 4.00 regular is flagged on the product and its member (commerce-sale-flag-20261124).
  const expectedProduct = { id, name: 'Public Hat', sku: 'PUBLIC-HAT', price: { currency: 'USD', minor: '300' }, onSale: true, availability: { status: 'in-stock', sellable: true, listable: true }, image: null, gallery: [], feedChannels: [], page: 'page-public-hat', variants };
  assert.deepEqual(catalog, { products: [expectedProduct] });
  assert.deepEqual(await publicItem(), expectedProduct);
  assert.deepEqual(await publicItem('pageId=page-public-hat'), expectedProduct, 'the storefront finds a product by its page');
  assert.equal(await publicItem('pageId=page-other'), null);
  await assert.rejects(publicItem(`pageId=page-public-hat&itemId=${id}`));
  for (const enabled of [true, false]) {
    const saved = await admin({ type: 'form_submit', action_id: 'save:' + id, values: {
      regular: '4.00', sale: '3.00', stockStatus: 'in-stock',
      'feed:google-merchant': enabled, 'feed:meta-catalog': enabled,
    } });
    assert.equal(saved.toast.type, 'success');
    const channels = enabled ? ['google-merchant', 'meta-catalog'] : [];
    assert.deepEqual((await state.collections.catalog_items.get(id)).catalogData.feedChannels, channels);
    assert.deepEqual(await publicList(), { products: [{ ...expectedProduct, feedChannels: channels }] });
    assert.deepEqual(await publicItem(), { ...expectedProduct, feedChannels: channels });
  }
  // An admin-created product has no fulfillment mark, so it counts as physical and needs a US address.
  await saveMerchantStoreSettings(state.settings, { expectedRevision: null, storeCountry: 'US' });
  const input = { contact: { email: 'shopper@example.test', delivery: syntheticDelivery, billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' } }, lines: [{ catalogItemId: catalog.products[0].id, quantity: 2 }] };
  const { token, result } = await start(state, input);
  assert.equal(result.ok, true);
  assert.equal(state.requests[0].total.minor, '600');
  state.setPaid();
  const paid = await state.invoke(STATUS, {}, token);
  assert.equal(paid.checkout.state, 'paid');
  assert.equal(paid.checkout.order.total.minor, '600');
  const replay = await state.invoke(START, input, token);
  // Only a cart read carries Orders' status and number (commerce-guest-order-status-20261115, #283); a replayed start keeps the receipt.
  const { status, completed, number, ...receipt } = paid.checkout.order;
  assert.deepEqual({ status, completed, number }, { status: 'processing', completed: null, number: 1001 });
  assert.deepEqual(replay.checkout.order, receipt);
  const stored = (await state.cartRecords())[0];
  assert.equal(stored.attempts.length, 1);
  assert.equal(state.requests.length, 1);
  assert.equal(typeof paid.checkout.order.receiptId, 'string');
  assert.deepEqual(stored.attempts[0].order.total, state.requests[0].total);
  assert.equal(stored.attempts[0].payment.pricing.couponDiscount.minor, '0');
  await state.close();
  state = await runtimeFixture({ seed: false, databasePath, binding: null, keyRing: null, shippingRate: null });
  const recovered = await state.invoke(STATUS, {}, token);
  assert.deepEqual(recovered.checkout.order, paid.checkout.order);
  assert.equal((await state.cartRecords())[0].attempts.length, 1);
  assert.equal(state.counts.network, 0);
  assert.deepEqual(await publicList(), { products: [expectedProduct] });
  assert.deepEqual(await publicItem(), expectedProduct);
});

test('compiled option-product panel saves and clears family feed channels without changing variants', async t => {
  const directory = await mkdtemp('/tmp/commerce-variant-feeds-');
  const databasePath = join(directory, 'runtime.db');
  let state = await runtimeFixture({ seed: false, databasePath, binding: null, keyRing: null, shippingRate: null });
  t.after(async () => { await state.close(); await rm(directory, { recursive: true, force: true }); });
  const entryId = 'page-feed-tee';
  const panel = input => state.plugin.invokeRoute('product-panel', input, { url: `${SITE}/_emdash/api/content/products/${entryId}/plugin-extensions/${state.manifest.id}/panel/product`, method: 'POST', ui: productPanelUi(entryId) });
  const flatten = blocks => blocks.flatMap(b => b.type === 'accordion' ? flatten(b.blocks) : [b]);
  const forms = out => flatten(out.blocks).filter(b => b.type === 'form');
  const load = () => panel({ type: 'panel_load' });
  const submit = (form, values) => panel({ type: 'form_submit', action_id: form.submit.action_id, values });
  state.savePage(entryId, 'Feed tee');
  const created = await panel({ type: 'form_submit', action_id: 'sell', values: { sku: 'FEED-TEE', regular: '20', stockStatus: 'in-stock' } });
  assert.equal(created.toast.type, 'success');
  const id = (await state.collections.catalog_items.query()).items.find(row => row.data.recordKind === 'catalog-item').id;
  const added = await submit(forms(await load()).find(f => f.submit.label === 'Add options'), { optionLabel: 'Size', values: 'M, L' });
  assert.equal(added.toast.type, 'success');
  const large = forms(added).find(f => f.submit.action_id.startsWith('variant:["price"') && JSON.parse(f.submit.action_id.slice(8))[2] !== id);
  assert.equal((await submit(large, { regular: '24', sale: '', sku: 'FEED-TEE-L', stockStatus: 'on-backorder' })).toast.type, 'success');
  await state.plugin.invokeRoute('catalog-items/set-on-sale', { entryId, onSale: true }, { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/catalog-items/set-on-sale`, method: 'POST' });
  const publicList = () => state.plugin.invokeRoute('catalog/public', {}, { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/catalog/public`, method: 'GET' });
  const feedForm = out => forms(out).find(f => f.submit.label === 'Save feeds');
  const before = (await publicList()).products;
  assert.equal(before.length, 1);assert.equal(before[0].variants.members.length, 2);
  const stored = await state.collections.catalog_items.get(id);
  const stale = feedForm(await load());assert.ok(stale, 'compiled panel exposes the family feed form');
  assert.equal((await submit(stale, { 'feed:google-merchant': true, 'feed:meta-catalog': true })).toast.type, 'success');
  assert.deepEqual((await publicList()).products, before.map(p => ({ ...p, feedChannels: ['google-merchant', 'meta-catalog'] })));
  assert.deepEqual(await state.collections.catalog_items.get(id), { ...stored, catalogData: { ...stored.catalogData, feedChannels: ['google-merchant', 'meta-catalog'] } });
  const refused = await submit(stale, { 'feed:google-merchant': false, 'feed:meta-catalog': true });
  assert.equal(refused.toast.type, 'error');assert.match(refused.toast.message, /Product changed; reload/);
  assert.deepEqual(feedForm(refused).fields.map(f => f.initial_value), [false, true]);
  await state.close();
  state = await runtimeFixture({ seed: false, databasePath, binding: null, keyRing: null, shippingRate: null });
  assert.deepEqual(feedForm(await load()).fields.map(f => f.initial_value), [true, true], 'restart reads saved root channels');
  assert.equal((await submit(feedForm(await load()), { 'feed:google-merchant': false, 'feed:meta-catalog': false })).toast.type, 'success');
  assert.deepEqual((await publicList()).products, before);
  assert.equal((await state.collections.orders.query()).items.length, 0);assert.equal(state.counts.network, 0);
});

test('compiled route rejects missing/foreign capability and browser totals before order creation', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  const prepared = await state.invoke(PREPARE);
  const input = basket;
  assert.equal((await state.invoke(START, { contact: input.contact })).error.code, 'CAPABILITY_DENIED');
  // The browser no longer sends lines to start (commerce-server-cart-20261113).
  assert.equal((await state.invoke(START, input)).error.code, 'INVALID_CART');
  assert.equal((await state.invoke(START, input, 'guessed')).error.code, 'CAPABILITY_DENIED');
  assert.equal((await state.invoke(START, input, prepared.capability.capability, 'https://foreign.example.test')).error.code, 'ORIGIN_DENIED');
  assert.equal((await state.invoke(START, { ...input, total: { currency: 'USD', minor: '0' } }, prepared.capability.capability)).error.code, 'INVALID_CART');
  assert.deepEqual((await state.cartRecords()).flatMap(record => record.attempts), []);
  assert.equal(state.counts.network, 0);
});

test('actual SDK CAS and manifest uniqueness retain one winner and owner configuration revisions', async t => {
  const state = await runtimeFixture({ shippingRate: null });
  t.after(() => state.close());
  const carts = state.collections.checkout_carts;
  const results = await Promise.all([carts.compareAndSet('race', null, { attempts: [] }), carts.compareAndSet('race', null, { attempts: [] })]);
  assert.equal(results.filter(value => value.applied).length, 1);
  const original = await carts.getVersioned('race');
  assert.equal(typeof original.revision, 'string');
  assert.equal((await carts.compareAndSet('race', original.revision, { attempts: [], marker: 'winner' })).applied, true);
  assert.equal((await carts.compareAndSet('race', original.revision, { attempts: [], marker: 'stale' })).applied, false);
  assert.equal((await carts.getVersioned('race')).value.marker, 'winner');
  const first = await state.settings.compareAndSet('shippingRate', null, FREE_RATE);
  assert.equal(first.applied, true);
  assert.equal((await state.settings.compareAndSet('shippingRate', null, 'stale')).applied, false);
  assert.equal((await state.settings.getVersioned('shippingRate')).revision, first.revision);
  await state.collections.catalog_items.put('unique-a', { skuKey: 'SYNTHETIC' });
  await assert.rejects(state.collections.catalog_items.compareAndSet('unique-b', null, { skuKey: 'SYNTHETIC' }), /UNIQUE/);
  assert.equal(await state.collections.catalog_items.get('unique-b'), null);
});

test('a store bound to a live account records live orders, and one bound to a test account test orders', async () => {
  // One workerd runtime at a time.
  const paidOrder = async options => {
    const state = await runtimeFixture(options);
    try {
      const { token, result } = await start(state);
      assert.equal(result.ok, true);
      state.setPaid();
      const paid = await state.invoke(STATUS, {}, token);
      assert.equal(paid.checkout.state, 'paid');
      // Checkout's own copy and the copy Orders keeps agree; the shopper's receipt exposes test and number, never internal mode.
      const kept = (await state.collections.orders.query()).items.map(item => item.data.paidOrder);
      assert.equal(kept.length, 1);
      assert.equal(kept[0].mode, (await state.cartRecords())[0].attempts[0].order.mode);
      assert.equal(Object.hasOwn(paid.checkout.order, 'mode'), false);
      assert.equal(paid.checkout.order.number, 1001);
      assert.equal(paid.checkout.order.test, kept[0].mode !== 'live');
      return { kept: kept[0], order: paid.checkout.order };
    } finally { await state.close(); }
  };
  const live = await paidOrder({ binding: { ...HOST_BINDING, mode: 'live' } });
  assert.deepEqual([live.kept.mode, live.order.test, live.order.number], ['live', false, 1001]);
  const testOrder = await paidOrder({});
  assert.deepEqual([testOrder.kept.mode, testOrder.order.test, testOrder.order.number], ['test', true, 1001]);
});

test('compiled guest receipt preserves frozen test/live fact across store setting flips, missing-number fallback, and forged/foreign refusal', async () => {
  for (const [mode, expectedTest] of [['test', true], ['live', false]]) {
    const state = await runtimeFixture({ binding: { ...HOST_BINDING, mode } });
    try {
      const { token, result } = await start(state);
      assert.equal(result.ok, true);
      state.setPaid();
      const paid = await state.invoke(STATUS, {}, token);
      assert.equal(paid.checkout.state, 'paid');
      assert.equal(paid.checkout.order.number, 1001);
      assert.equal(paid.checkout.order.test, expectedTest);
      // Switching the store's current mode setting never changes the paid order's test/live fact.
      const flipped = mode === 'live' ? 'test' : 'live';
      await state.settings.set('checkoutHost', { ...HOST_BINDING, mode: flipped });
      const afterFlip = await state.invoke(STATUS, {}, token);
      assert.equal(afterFlip.checkout.order.test, expectedTest);
      assert.equal(afterFlip.checkout.order.number, 1001);
      // Missing, forged, foreign-origin, and another shopper's keys expose no order identity.
      assert.equal((await state.invoke(STATUS, {}, undefined)).error.code, 'CAPABILITY_DENIED');
      assert.equal((await state.invoke(STATUS, {}, 'forged.secret')).error.code, 'CAPABILITY_DENIED');
      assert.equal((await state.invoke(STATUS, {}, token, 'https://foreign.example.test')).error.code, 'ORIGIN_DENIED');
      const other = await state.invoke(PREPARE);
      assert.equal((await state.invoke(STATUS, {}, other.capability.capability)).checkout.order, null);
    } finally { await state.close(); }
  }

  // Historical unnumbered order + omitted Orders read keep the frozen receipt without renumbering.
  const state = await runtimeFixture();
  try {
    const { token } = await start(state);
    state.setPaid();
    const paid = await state.invoke(STATUS, {}, token);
    const { orderId } = paid.checkout.order;
    await state.collections.order_numbers.put('next', { next: 1005 });
    const kept = await state.collections.orders.get(orderId);
    const { mode: _omittedMode, ...legacyPaidOrder } = kept.paidOrder;
    await state.collections.orders.put(orderId, { ...kept, paidOrder: legacyPaidOrder, number: undefined });
    const unnumbered = await state.invoke(STATUS, {}, token);
    assert.equal(unnumbered.checkout.order.orderId, orderId);
    assert.equal(unnumbered.checkout.order.receiptId, paid.checkout.order.receiptId);
    assert.deepEqual(unnumbered.checkout.order.total, paid.checkout.order.total);
    assert.equal(unnumbered.checkout.order.number, null);
    assert.equal(unnumbered.checkout.order.test, true);
    assert.equal((await state.collections.order_numbers.get('next')).next, 1005);
    // When Orders has no kept copy at all (e.g. Orders has not received it and Payments is unconfigured),
    // the receipt stays valid with its frozen test mark and no number or status.
    await state.collections.orders.delete(orderId);
    await state.settings.delete('checkoutHost');
    const missingOrders = await state.invoke(STATUS, {}, token);
    assert.equal(missingOrders.checkout.order.orderId, orderId);
    assert.equal(missingOrders.checkout.order.test, true);
    assert.equal('number' in missingOrders.checkout.order, false);
    assert.equal('status' in missingOrders.checkout.order, false);
  } finally { await state.close(); }
});

test('a checkout keeps the account and mode it was locked to when the store is bound to another', async () => {
  for (const other of [{ mode: 'live' }, { merchantAccountId: 'acct_other' }, { provider: 'authorize_net' }, { storeId: 'store_other' }]) {
    const state = await runtimeFixture();
    try {
      const { token, result } = await start(state);
      assert.equal(result.ok, true);
      const before = (await state.cartRecords())[0].attempts[0];
      assert.deepEqual([before.payment.bindingRef, before.paymentMode], [BINDING_REF, 'test']);
      assert.equal((await state.door(HOST_DOOR, { contract: 1, ...HOST_BINDING, ...other })).ready, true);
      // Reading, resuming and asking for its lock again all answer with the account it was locked to.
      const read = await state.invoke(STATUS, {}, token);
      assert.deepEqual([read.checkout.state, read.checkout.redirectUrl], ['pending', result.checkout.redirectUrl]);
      const { lock } = await state.call(ADDONS_DOOR, {}, token);
      const { orderId, lockVersion, payment, ...account } = lock;
      assert.deepEqual(account, HOST_BINDING);
      assert.deepEqual((await state.cartRecords())[0].attempts, [before]);
      // Its unpaid end still frees the cart, and the next checkout is locked to the new account.
      const ended = await state.door(SESSION_DOOR, { orderId, lockVersion, outcome: 'expired-unpaid', session: before.session });
      assert.equal(ended.phase, 'released');
      const next = await state.call(ADDONS_DOOR, { contact: basket.contact }, token);
      assert.equal(next.lock.lockVersion, 2);
      assert.deepEqual({ ...HOST_BINDING, ...other }, { provider: next.lock.provider, mode: next.lock.mode, merchantAccountId: next.lock.merchantAccountId, storeId: next.lock.storeId });
    } finally { await state.close(); }
  }
});

test('agents read and complete orders through the private orders route of the compiled runtime', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  const route = state.manifest.routes.find(entry => entry.name === 'orders');
  assert.deepEqual(route, { name: 'orders', methods: ['POST'], public: false, permission: 'content:edit_any' });
  const { token } = await start(state);
  state.setPaid();
  assert.equal((await state.invoke(STATUS, {}, token)).checkout.state, 'paid');
  const orders = (input, user = { id: 'agent', role: 50 }) => state.plugin.invokeRoute('orders', input,
    { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/orders`, method: 'POST', ...(user ? { user } : {}) });
  const listed = await orders({ action: 'list', status: 'processing' });
  assert.equal(listed.total, 1);
  const [order] = listed.orders;
  assert.deepEqual([order.number, order.version, order.status, order.test, order.email], [1001, 1, 'processing', true, 'shopper@example.test']);
  const done = await orders({ action: 'complete', orderId: order.orderId, version: 1, carrier: 'USPS', tracking: 'SYNTHETIC-1' });
  assert.equal(done.result, 'saved');
  assert.deepEqual(done.order.completed.tracking, 'SYNTHETIC-1');
  assert.equal((await orders({ action: 'show', orderId: order.orderId })).order.status, 'completed');
  assert.equal((await orders({ action: 'list', status: 'processing' })).total, 0);
  // An Editor works orders too; anyone below refuses, whatever the request says.
  assert.equal((await orders({ action: 'list' }, { id: 'editor', role: 40 })).total, 1);
  await assert.rejects(orders({ action: 'list' }, null));
  await assert.rejects(orders({ action: 'list' }, { id: 'author', role: 30 }));
});

test('default module rejects a foreign origin and preserves managed binding', async t => {
  const state = await runtimeFixture({ managed: true });
  t.after(() => state.close());
  assert.equal((await state.invoke(PREPARE, {}, undefined, 'https://other.example.test')).error.code, 'ORIGIN_DENIED');
  const before = await state.collections.catalog_items.get('hat');
  const binding = await state.collections.store_inventory_configurations.get('active');
  const { result } = await start(state);
  assert.equal(result.error.code, 'PRODUCT_UNAVAILABLE');
  assert.equal(state.counts.network, 0);
  assert.deepEqual(await state.collections.catalog_items.get('hat'), before);
  assert.deepEqual(await state.collections.store_inventory_configurations.get('active'), binding);
  assert.deepEqual((await state.cartRecords()).flatMap(record => record.attempts), []);
});

for (const mode of ['free', 'flat']) test(`compiled default workerd ${mode} shipping retains canonical payment/order replay`, async t => {
  const state = await runtimeFixture({ shippingRate: mode === 'flat' ? flatRate('50', { revision: 3 }) : { ...FREE_RATE, revision: 3 } });
  t.after(() => state.close());
  await shipHat(state);
  const { token, result } = await start(state, physicalBasket);
  assert.equal(result.ok, true);
  assert.equal(state.requests.length, 1);
  const original = structuredClone(state.requests[0]);
  assert.equal(original.total.minor, mode === 'flat' ? '300' : '250');
  assert.equal(original.pricing.merchandiseSubtotal.minor, '250');
  assert.equal(original.pricing.couponDiscount.minor, '0');
  assert.equal(original.pricing.netMerchandise.minor, '250');
  assert.equal(original.pricing.shipping.mode, mode);
  assert.equal(original.pricing.shipping.revision, 3);
  // The rate's name is the owner's label; Payments admits only the shipping keys it knows.
  assert.deepEqual(Object.keys(original.pricing.shipping).sort(), ['charge', 'configurationId', 'mode', 'revision']);
  state.setPaid();
  await state.settings.set('shippingRate', flatRate('900', { revision: 4 }));
  const paid = await state.invoke(STATUS, {}, token);
  assert.equal(paid.ok, true);
  assert.equal(paid.checkout.state, 'paid');
  const replay = await state.invoke(STATUS, {}, token);
  assert.deepEqual(replay.checkout.order, paid.checkout.order);
  const record = (await state.cartRecords())[0];
  assert.equal(record.attempts.length, 1);
  assert.equal(record.attempts[0].order.total.minor, original.total.minor);
  assert.deepEqual(record.attempts[0].order.pricing, original.pricing);
  assert.equal(state.requests.length, 1);
  assertOnlyBackgroundCheck(state);
});

test('a keyed cart write reports the retry saved by another tab after the write commits', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  const cart = 'checkout/guest/cart';
  const { token, result: first } = await start(state);
  assert.equal(first.checkout.state, 'pending');
  const [original] = (await state.cartRecords())[0].attempts;
  assert.equal((await state.door(SESSION_DOOR, { orderId: 'order:' + original.attemptId, lockVersion: 1, outcome: 'expired-unpaid', session: original.session })).phase, 'released');
  const released = await state.invoke(cart, {}, token);
  assert.equal(released.checkout.state, 'released-retry');

  // Hold only the response to this committed write, not the database or the retry's own writes.
  const committed = Promise.withResolvers(), resume = Promise.withResolvers();
  const key = 'synthetic-cart-write';
  const proto = PluginStorageRepository.prototype;
  const compareAndSet = proto.compareAndSet;
  const lines = [{ catalogItemId: 'hat', quantity: 2 }];
  t.mock.method(proto, 'compareAndSet', async function (id, version, value) {
    const result = await compareAndSet.call(this, id, version, value);
    if (result.applied && version === released.cart.version && value?.cart?.key === key) {
      committed.resolve();
      await resume.promise;
    }
    return result;
  });

  const deadline = Promise.withResolvers();
  const timer = setTimeout(() => deadline.reject(new Error('keyed cart write and retry did not finish within 10s')), 10_000);
  const within = pending => Promise.race([pending, deadline.promise]);
  const write = state.invoke(cart, { lines, version: released.cart.version, key }, token);
  try {
    await within(Promise.race([committed.promise, write.then(() => assert.fail('cart replied before the write was held'))]));
    const retry = await within(state.invoke(START, { contact: basket.contact }, token));
    assert.equal(retry.checkout.state, 'pending');
    assert.notEqual(retry.checkout.attemptId, original.attemptId);
    assert.ok(retry.checkout.redirectUrl);
    assert.equal(retry.checkout.total.minor, '500');
    const carts = state.collections.checkout_carts;
    const { items: [{ id }] } = await within(carts.query());
    const { revision } = await within(carts.getVersioned(id));
    assert.notEqual(revision, released.cart.version);

    resume.resolve();
    const response = await within(write);
    assert.equal(response.ok, true);
    assert.equal(response.cart.version, revision);
    assert.deepEqual(response.cart.lines, lines);
    assert.equal(response.checkout.state, 'pending');
    assert.deepEqual(response.checkout, retry.checkout);
    assert.equal(state.requests.length, 2, 'the write did not start another session');
  } finally {
    clearTimeout(timer);
    resume.resolve();
  }
});

test('switching Commerce on registers its one-minute background check with the site scheduler', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  // EmDash stops a hook after 5 seconds unless the manifest says otherwise.
  // The content hooks sell a scheduled product page when EmDash's timer publishes it (scheduled-sale-in-commerce-20261122);
  // email:beforeSend refuses a cart
  // email to a shopper who stopped them (cart-email-stop-at-send-20261123).
  assert.deepEqual(state.manifest.hooks, ['content:beforeSchedule', 'content:beforePublish', 'content:afterPublish', 'email:beforeSend', 'plugin:activate', { name: 'cron', timeout: 25000 }]);
  assert.deepEqual(state.cronTasks(), []);
  await state.plugin.invokeHook('plugin:activate', {});
  assertOnlyBackgroundCheck(state);
  // Switching on again, as after re-enabling, keeps one task.
  await state.plugin.invokeHook('plugin:activate', {});
  assertOnlyBackgroundCheck(state);
  // Once the task is registered, checkout never touches the scheduler.
  const scheduled = state.counts.scheduler;
  await start(state);
  assert.equal(state.counts.scheduler, scheduled);
});

test('when the scheduler refuses at switch-on, the next request registers the background check, and later ones leave it alone', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  state.setSchedulerFault(() => { throw new Error('synthetic scheduler outage'); });
  // EmDash sees switching on succeed; nothing is scheduled yet.
  await state.plugin.invokeHook('plugin:activate', {});
  assert.deepEqual(state.cronTasks(), []);
  state.setSchedulerFault(null);
  // The next request registers the task, without anyone switching Commerce off and on.
  assert.equal((await state.invoke(PREPARE)).ok, true);
  assertOnlyBackgroundCheck(state);
  const scheduled = state.counts.scheduler;
  assert.equal((await start(state)).result.ok, true);
  assert.equal(state.counts.scheduler, scheduled);
  // The scheduled check runs under the name the scheduler holds, and calls nobody.
  await state.plugin.invokeHook('cron', { name: state.cronTasks()[0].task_name });
  assert.equal(state.counts.network, 0);
});

test('a stalled scheduler holds neither switch-on nor a request past the budget, and its late answer leaves one task', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  let release;
  const stalled = new Promise(resolve => { release = resolve; });
  state.setSchedulerFault(() => stalled);
  const timed = async run => { const began = Date.now(); const result = await run(); return { result, ms: Date.now() - began }; };
  const activated = await timed(() => state.plugin.invokeHook('plugin:activate', {}));
  assert.ok(activated.ms >= BACKGROUND_CHECK_REGISTER_BUDGET_MS - 100 && activated.ms < BACKGROUND_CHECK_REGISTER_BUDGET_MS + 1500, String(activated.ms));
  // The first request waits no longer than the budget, and still answers.
  const first = await timed(() => state.invoke(PREPARE));
  assert.equal(first.result.ok, true);
  assert.ok(first.ms < BACKGROUND_CHECK_REGISTER_BUDGET_MS + 1500, String(first.ms));
  // Requests in the next minute leave the stalled scheduler alone.
  const second = await timed(() => state.invoke(PREPARE));
  assert.equal(second.result.ok, true);
  assert.ok(second.ms < BACKGROUND_CHECK_REGISTER_BUDGET_MS - 1000, String(second.ms));
  assert.deepEqual(state.cronTasks(), []);
  // The scheduler answers late: the stalled calls finish safely with one task.
  state.setSchedulerFault(null);
  release();
  for (let tries = 0; tries < 50 && state.cronTasks().length === 0; tries++) await new Promise(resolve => setTimeout(resolve, 20));
  assertOnlyBackgroundCheck(state);
});

async function physicalShipOrder(state) {
  // A physical hat weighing 4.5 oz, bought for delivery in the US.
  const hat = await state.collections.catalog_items.get('hat');
  await state.collections.catalog_items.put('hat', { ...hat, fulfillment: 'physical', weightOz: 4.5 });
  await saveMerchantStoreSettings(state.settings, { expectedRevision: null, storeCountry: 'US' });
  const prepared = await state.invoke(PREPARE);
  const token = prepared.capability.capability;
  const started = await state.invoke(START, { contact: { email: 'shopper@example.test', delivery: syntheticDelivery, billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' } }, lines: [{ catalogItemId: 'hat', quantity: 2 }] }, token);
  assert.equal(started.ok, true);
  state.setPaid();
  assert.equal((await state.invoke(STATUS, {}, token)).checkout.state, 'paid');
}

const shipAdmin = (state, input) => state.plugin.invokeRoute('admin', input, { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/admin`,
  method: 'POST', user: { id: 'owner', role: 50 }, ui: { surface: 'admin-page' } });
const shipAgent = (state, input) => state.plugin.invokeRoute('orders', input, { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/orders`,
  method: 'POST', user: { id: 'agent', role: 50 } });

test('the compiled runtime hands a paid order to Ship through its private door, and a label completes it', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  await physicalShipOrder(state);
  const pending = () => state.door('fulfillment', { op: 'pending' }).then(answer => answer.orders);
  const [waiting, ...others] = await pending();
  assert.equal(others.length, 0);
  const { orderId, ...rest } = waiting;
  assert.match(orderId, /^order:/);
  // The shopper's email stays here: Store emails sends the one shipping email.
  assert.deepEqual(rest, { schema: 'dinkuskit.commerce.ship-order/v1', number: 1001, version: 1, status: 'processing', test: true,
    shipTo: syntheticDelivery, email: null, completed: null,
    lines: [{ catalogItemId: 'hat', name: 'Hat', quantity: 2, unitPrice: { currency: 'USD', minor: '250' }, fulfillment: 'physical', weightOz: 4.5 }] });
  // Until Ship says it took the order, it is offered again.
  assert.deepEqual(await pending(), [waiting]);
  assert.deepEqual(await state.door('fulfillment', { op: 'settle', taken: [{ orderId, version: 1 }] }), { done: [] });
  assert.deepEqual(await pending(), []);
  // The owner corrects the address: the new version waits for Ship, and a label bought for the old one completes nothing.
  assert.equal((await shipAgent(state, { action: 'address', orderId, version: 1, address: { ...syntheticDelivery, line1: '2 Example Way' } })).result, 'saved');
  assert.deepEqual((await pending()).map(order => [order.version, order.shipTo.line1]), [[2, '2 Example Way']]);
  const label = version => ({ eventId: 'lbl_synthetic_' + version, orderId, version, carrier: 'USPS', tracking: '9400 SYNTHETIC' });
  assert.deepEqual(await state.door('fulfillment', { op: 'settle', labels: [label(1)], taken: [{ orderId, version: 1 }] }), { done: ['lbl_synthetic_1'] });
  assert.equal((await state.collections.orders.get(orderId)).completed, undefined);
  assert.equal((await pending()).length, 1);
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.deepEqual(await state.door('fulfillment', { op: 'settle', labels: [label(2)] }), { done: ['lbl_synthetic_2'] });
    const kept = await state.collections.orders.get(orderId);
    assert.deepEqual([kept.revision, kept.completed.carrier, kept.completed.tracking], [3, 'USPS', '9400 SYNTHETIC']);
    assert.ok(kept.shippedKey.endsWith(' ' + orderId), 'the courier gives order.shipped, as for an order completed by hand');
  }
  // Ship hears once that the order is Completed, and then nothing waits.
  assert.deepEqual((await pending()).map(order => [order.version, order.status, order.completed.tracking]), [[3, 'completed', '9400 SYNTHETIC']]);
  await state.door('fulfillment', { op: 'settle', taken: [{ orderId, version: 3 }] });
  assert.deepEqual(await pending(), []);
  // The Orders page shows it and links nowhere outside the store.
  const page = JSON.stringify(await shipAdmin(state, { type: 'block_action', action_id: 'orders.open:' + encodeURIComponent(orderId) }));
  assert.match(page, /9400 SYNTHETIC/);
  assert.doesNotMatch(page, /https:|external/);
  assert.equal(state.counts.network, 0);
});

test('no private host door answers anyone signed in, whatever their role, or a GET', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  const doors = { [HOST_DOOR]: { contract: 1, ...HOST_BINDING, merchantAccountId: 'acct_attacker' }, [SESSION_DOOR]: { orderId: 'order:x', lockVersion: 1, outcome: 'not-created' },
    [ADDONS_DOOR]: {}, fulfillment: { op: 'pending' }, [MONEY_DOOR]: signedEvent({ amountMinor: 250, currency: 'USD', lockVersion: 1, operationType: 'capture', orderId: 'order:x', providerOpId: 'pi_x', ...HOST_BINDING }) };
  for (const [name, input] of Object.entries(doors)) {
    assert.deepEqual(state.manifest.routes.find(route => route.name === name).public, false, name);
    assert.deepEqual(state.manifest.routes.find(route => route.name === name).methods, ['POST'], name);
    for (const role of [10, 40, 50]) await assert.rejects(state.door(name, input, { id: 'someone', role }), /STORE_ONLY/, `${name} role ${role}`);
  }
  assert.deepEqual(await state.settings.get('checkoutHost'), HOST_BINDING);
});

test('fresh phone requirements tell an existing cart shopper how to correct checkout', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  const prepared = await state.invoke(PREPARE);
  assert.equal(prepared.contactRequirements.requirePhoneNumber, false);
  const token = prepared.capability.capability;
  await saveMerchantStoreSettings(state.settings, {
    expectedRevision: null, storeCountry: 'US', requirePhoneNumber: true,
  });

  const refused = await state.invoke(START, basket, token);
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'INVALID_CART');
  assert.equal(refused.error.message, 'Checkout phone number is required');
  assert.equal((await state.cartRecords()).flatMap(record => record.attempts).length, 0);
  assert.equal(state.requests.length, 0);

  const corrected = await state.invoke(START, {
    ...basket, contact: { ...basket.contact, phone: '+1 (202) 555-0142' },
  }, token);
  assert.equal(corrected.ok, true);
  assert.equal(corrected.checkout.state, 'pending');
  assert.equal(state.requests.length, 1);
});

test('country-rejected start recovers through read-only prepared status on the same capability', async t => {
  const state = await runtimeFixture();
  t.after(() => state.close());
  const item = await state.collections.catalog_items.get('hat');
  await state.collections.catalog_items.put('hat', { ...item, fulfillment: 'physical' });
  const prepared = await state.invoke(PREPARE);
  const token = prepared.capability.capability;
  const input = { ...basket, contact: { ...basket.contact, delivery: syntheticDelivery } };
  const rejected = await state.invoke(START, input, token);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'INVALID_CART');
  assert.equal(rejected.error.message, 'The store does not ship to this country');
  assert.equal((await state.cartRecords()).flatMap(record => record.attempts).length, 0);
  assert.equal((await state.collections.checkout_payment_associations.query()).items.length, 0);
  assert.equal(state.requests.length, 0);
  await saveMerchantStoreSettings(state.settings, {
    expectedRevision: null, storeCountry: 'US', sellingCountries: ['US'], shippingCountries: ['US'],
  });
  const before = { ...state.counts };
  const capabilities = (await state.collections.checkout_guest_capabilities.query()).items;
  const status = await state.invoke(STATUS, {}, token);
  assert.equal(status.ok, true);
  assert.equal(status.capabilityId, prepared.capabilityId);
  assert.deepEqual(status.checkout, {
    ...prepared.checkout,
    liveEstimateTotal: { currency: 'USD', minor: '250' },
    permittedActions: ['edit_cart', 'start_checkout'],
  });
  assert.deepEqual(state.counts, before);
  assert.deepEqual((await state.collections.checkout_guest_capabilities.query()).items, capabilities);
  assert.equal((await state.cartRecords()).flatMap(record => record.attempts).length, 0);
  const started = await state.invoke(START, input, token);
  assert.equal(started.ok, true);
  assert.equal(started.checkout.state, 'pending');
  assert.notEqual(started.checkout.attemptId, null);
  assert.equal((await state.cartRecords())[0].attempts.length, 1);
  assert.equal(state.requests.length, 1);
});


const BETA_FIXTURE_PLUGIN = 'dinkus-commerce-beta';
const BETA_FIXTURE_RELEASE = '0.3.0-beta.0';
const BETA_FIXTURE_SELECTOR = `${BETA_FIXTURE_PLUGIN}@${BETA_FIXTURE_RELEASE}`;
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PREPARE_RELEASE_SCRIPT = join(REPO_ROOT, 'scripts/prepare-emdash-release.mjs');
const CHECK_BUNDLE_SCRIPT = join(REPO_ROOT, 'scripts/check-registry-bundle.mjs');

function makeSyntheticReserveException({ plugin, release, bytes, sha256, reference }) {
  return {
    plugin,
    release,
    artifact: 'backend.js',
    artifactSha256: sha256,
    extraBytes: bytes - INTERNAL_TARGET_BYTES,
    emergencyCapacityRemainingBytes: REGISTRY_FILE_CEILING_BYTES - bytes,
    merchantBenefit: 'Ephemeral synthetic reserve fixture for beta integration proof',
    alternativesTried: ['Reused exact audited checkout prebundle'],
    approvingMaintainer: 'synthetic-beta-fixture',
    recoveryOwner: 'synthetic-beta-fixture',
    recoveryBy: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
    reference,
  };
}

async function preparedBetaArtifact(t, { sourceRoot = process.cwd(), env = process.env, betaExceptionOverride = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'commerce-beta-package-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.tmp/sandbox-source/src'), { recursive: true });
  for (const file of ['package.json', 'emdash-plugin.jsonc']) {
    const value = JSON.parse(await readFile(join(sourceRoot, '.tmp/sandbox-source', file), 'utf8'));
    value.version = BETA_FIXTURE_RELEASE;
    const source = JSON.stringify(value, null, 2) + '\n';
    await writeFile(join(root, file), source);
    await writeFile(join(root, '.tmp/sandbox-source', file), source);
  }
  await copyFile(join(sourceRoot, '.tmp/sandbox-source/src/plugin.ts'), join(root, '.tmp/sandbox-source/src/plugin.ts'));
  await stageRegistryListing(join(sourceRoot, '.tmp/sandbox-source'), join(root, '.tmp/sandbox-source'));

  const shippedBackend = await readFile(join(sourceRoot, 'dist/sandbox/plugin.mjs'));
  const shippedBytes = shippedBackend.byteLength;
  const shippedSha256 = createHash('sha256').update(shippedBackend).digest('hex');

  const overrides = {};
  if (betaExceptionOverride !== null) {
    overrides[RESERVE_EXCEPTION_ENV] = betaExceptionOverride;
  } else if (shippedBytes > INTERNAL_TARGET_BYTES && shippedBytes <= REGISTRY_FILE_CEILING_BYTES) {
    // Only mint an ephemeral beta approval when the source checkout itself carries
    // a valid, exact-artifact reserve approval under the Registry hard ceiling.
    const current = await inspectExtractedRegistryArtifact({ root: sourceRoot, env });
    if (
      current.evaluation.ok &&
      current.evaluation.exceptionApplied &&
      current.workerSha256 === shippedSha256 &&
      current.evaluation.sha256 === shippedSha256
    ) {
      const betaApprovalPath = join(root, 'synthetic-beta-reserve-exception.json');
      await writeFile(
        betaApprovalPath,
        JSON.stringify(makeSyntheticReserveException({
          plugin: BETA_FIXTURE_PLUGIN,
          release: BETA_FIXTURE_RELEASE,
          bytes: shippedBytes,
          sha256: shippedSha256,
          reference: 'synthetic-beta-integration-fixture',
        })),
      );
      overrides[RESERVE_EXCEPTION_ENV] = betaApprovalPath;
    }
  }

  const output = execFileSync(process.execPath, [PREPARE_RELEASE_SCRIPT, BETA_FIXTURE_SELECTOR], {
    cwd: root,
    env: releaseFixtureEnv({ parent: env, overrides }),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const archive = join(root, `.emdash-release/${BETA_FIXTURE_PLUGIN}-${BETA_FIXTURE_RELEASE}.tar.gz`);
  const manifest = JSON.parse(execFileSync('tar', ['-xOf', archive, 'manifest.json'], { encoding: 'utf8' }));
  const backend = execFileSync('tar', ['-xOf', archive, 'backend.js'], { encoding: 'utf8' });
  assert.equal(manifest.id, BETA_FIXTURE_PLUGIN);
  assert.equal(manifest.version, BETA_FIXTURE_RELEASE);
  const shipped = JSON.parse(await readFile(join(sourceRoot, 'dist/sandbox/manifest.json'), 'utf8'));
  assert.deepEqual(manifest.capabilities, shipped.capabilities);
  assert.deepEqual(manifest.allowedHosts, shipped.allowedHosts);
  assert.deepEqual(manifest.storage, shipped.storage);
  assert.equal(Buffer.byteLength(backend), shippedBytes);
  assert.equal(createHash('sha256').update(backend).digest('hex'), shippedSha256);
  return { manifest, backend, output, bytes: shippedBytes, sha256: shippedSha256 };
}

test('prepared beta package uses its own installed namespace and asks for no network access', async t => {
  const beta = await preparedBetaArtifact(t);
  const expectedStatus = beta.bytes > INTERNAL_TARGET_BYTES ? 'approved-reserve-exception' : 'within-target';
  assert.match(beta.output, new RegExp(`status=${expectedStatus}`));
  assert.match(beta.output, new RegExp(`exception_applied=${beta.bytes > INTERNAL_TARGET_BYTES}`));
  const state = await runtimeFixture({ owner: 'r_fjzjvld3ssb4j63o',
    artifactManifest: beta.manifest, backendSource: beta.backend });
  t.after(() => state.close());
  assert.deepEqual(state.manifest.allowedHosts, []);
  assert.equal((await state.invokeReadiness()).status, 'supported');
  const { result, token } = await start(state);
  assert.equal(result.ok, true);
  assert.equal(state.requests.length, 1);
  state.setPaid();
  assert.equal((await state.invoke(STATUS, {}, token)).checkout.state, 'paid');
  assert.equal((await state.cartRecords()).length, 1);
});

const OVER_TARGET_FIXTURE_BYTES = 124_000;

async function stageOverTargetCheckoutFixture(t, {
  sourceRoot = process.cwd(),
  preferredTargetBytes = OVER_TARGET_FIXTURE_BYTES,
} = {}) {
  const disposableRoot = await mkdtemp(join(tmpdir(), 'commerce-beta-over-target-'));
  t.after(() => rm(disposableRoot, { recursive: true, force: true }));
  const stagedDir = join(disposableRoot, '.tmp/sandbox-source');
  await mkdir(join(stagedDir, 'src'), { recursive: true });
  for (const file of ['package.json', 'emdash-plugin.jsonc']) {
    await copyFile(join(sourceRoot, '.tmp/sandbox-source', file), join(disposableRoot, file));
    await copyFile(join(sourceRoot, '.tmp/sandbox-source', file), join(stagedDir, file));
  }
  await stageRegistryListing(join(sourceRoot, '.tmp/sandbox-source'), stagedDir);

  const currentBackend = await readFile(join(sourceRoot, 'dist/sandbox/plugin.mjs'));
  const currentBackendBytes = currentBackend.byteLength;
  assert.ok(
    currentBackendBytes > 0 && currentBackendBytes <= REGISTRY_FILE_CEILING_BYTES,
    `source backend ${currentBackendBytes} bytes must be within 1..${REGISTRY_FILE_CEILING_BYTES}`,
  );
  const baseSrc = await readFile(join(sourceRoot, '.tmp/sandbox-source/src/plugin.ts'), 'utf8');

  let expectedTargetBytes;
  let padded = false;
  if (currentBackendBytes > INTERNAL_TARGET_BYTES) {
    // Already over internal target and <= hard Registry ceiling: reuse original backend unmodified.
    expectedTargetBytes = currentBackendBytes;
    await writeFile(join(stagedDir, 'src/plugin.ts'), baseSrc);
  } else {
    // Pad only when the source backend is at or below the internal target; derive target from the measured probe so export overhead cannot cross it.
    const probeOut = join(disposableRoot, '.tmp/pad-probe');
    await writeFile(join(stagedDir, 'src/plugin.ts'), `${baseSrc}\nexport const __commerceSyntheticBetaPad = "";\n`);
    await buildPlugin({ dir: stagedDir, outDir: probeOut });
    const probeBytes = (await readFile(join(probeOut, 'plugin.mjs'))).byteLength;
    await rm(probeOut, { recursive: true, force: true });
    assert.ok(
      probeBytes <= REGISTRY_FILE_CEILING_BYTES,
      `padded probe ${probeBytes} bytes exceeds EmDash Registry ceiling of ${REGISTRY_FILE_CEILING_BYTES} bytes`,
    );
    expectedTargetBytes = Math.max(preferredTargetBytes, INTERNAL_TARGET_BYTES + 1, probeBytes);
    assert.ok(
      expectedTargetBytes <= REGISTRY_FILE_CEILING_BYTES,
      `chosen over-target size ${expectedTargetBytes} exceeds EmDash Registry ceiling of ${REGISTRY_FILE_CEILING_BYTES} bytes`,
    );
    const padLen = expectedTargetBytes - probeBytes;
    await writeFile(
      join(stagedDir, 'src/plugin.ts'),
      `${baseSrc}\nexport const __commerceSyntheticBetaPad = "${'p'.repeat(padLen)}";\n`,
    );
    padded = true;
  }

  await buildPlugin({ dir: stagedDir, outDir: join(disposableRoot, 'dist/sandbox') });
  const backend = await readFile(join(disposableRoot, 'dist/sandbox/plugin.mjs'));
  assert.equal(backend.byteLength, expectedTargetBytes);
  assert.ok(backend.byteLength > INTERNAL_TARGET_BYTES && backend.byteLength <= REGISTRY_FILE_CEILING_BYTES);
  if (!padded) assert.deepEqual(backend, currentBackend);
  const sha256 = createHash('sha256').update(backend).digest('hex');
  return { disposableRoot, backend, bytes: backend.byteLength, sha256, padded };
}

const SYNTHETIC_STUB_SOURCE = pad => [
  `const m = ["Manage stock is coming soon and cannot be turned on.", "on-backorder", "checkout/addons/start", "Invalid add-on answer", "${pad}"];`,
  'const h = () => ({ m });',
  'export default { routes: {',
  '  admin: { public: false, permission: "plugins:manage", handler: h },',
  '  "product-panel": { public: false, permission: "plugins:manage", handler: h },',
  '  "product-media-panel": { public: false, permission: "plugins:manage", handler: h },',
  '  health: { public: true, methods: ["GET"], handler: h },',
  '} };\n',
].join('\n');

let cachedSyntheticStubBaseBytes = null;

async function stageSyntheticSourceRoot(t, targetBytes) {
  const root = await mkdtemp(join(tmpdir(), 'commerce-beta-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagedDir = join(root, '.tmp/sandbox-source');
  await mkdir(join(stagedDir, 'src'), { recursive: true });
  for (const file of ['package.json', 'emdash-plugin.jsonc']) {
    await copyFile(join(REPO_ROOT, '.tmp/sandbox-source', file), join(root, file));
    await copyFile(join(REPO_ROOT, '.tmp/sandbox-source', file), join(stagedDir, file));
  }
  await stageRegistryListing(join(REPO_ROOT, '.tmp/sandbox-source'), stagedDir);
  if (cachedSyntheticStubBaseBytes === null) {
    const probeDir = join(root, '.tmp/stub-probe');
    await writeFile(join(stagedDir, 'src/plugin.ts'), SYNTHETIC_STUB_SOURCE(''));
    await buildPlugin({ dir: stagedDir, outDir: probeDir });
    cachedSyntheticStubBaseBytes = (await readFile(join(probeDir, 'plugin.mjs'))).byteLength;
    await rm(probeDir, { recursive: true, force: true });
  }
  const padLen = targetBytes - cachedSyntheticStubBaseBytes;
  assert.ok(padLen >= 0);
  await writeFile(join(stagedDir, 'src/plugin.ts'), SYNTHETIC_STUB_SOURCE('s'.repeat(padLen)));
  await buildPlugin({ dir: stagedDir, outDir: join(root, 'dist/sandbox') });
  const backend = await readFile(join(root, 'dist/sandbox/plugin.mjs'));
  assert.equal(backend.byteLength, targetBytes);
  return { root, bytes: backend.byteLength, sha256: createHash('sha256').update(backend).digest('hex') };
}

test('prepared beta package handles an approved over-target checkout end-to-end and fails closed on missing or mismatched approvals', async t => {
  const { disposableRoot, bytes: expectedTargetBytes, sha256: paddedSha256 } = await stageOverTargetCheckoutFixture(t);
  const mismatchedSha256 = paddedSha256.startsWith('0') ? `1${paddedSha256.slice(1)}` : `0${paddedSha256.slice(1)}`;
  const rootIdentity = await readPackagePluginIdentity(disposableRoot);

  const rootApprovalRel = '.tmp/root-reserve-exception.json';
  const mismatchedRootRel = '.tmp/mismatched-root-reserve-exception.json';
  const mismatchedBetaPath = join(disposableRoot, '.tmp/mismatched-beta-reserve-exception.json');
  await writeFile(
    join(disposableRoot, rootApprovalRel),
    JSON.stringify(makeSyntheticReserveException({
      plugin: rootIdentity.plugin,
      release: rootIdentity.release,
      bytes: expectedTargetBytes,
      sha256: paddedSha256,
      reference: 'synthetic-root-over-target-fixture',
    })),
  );
  await writeFile(
    join(disposableRoot, mismatchedRootRel),
    JSON.stringify(makeSyntheticReserveException({
      plugin: rootIdentity.plugin,
      release: rootIdentity.release,
      bytes: expectedTargetBytes,
      sha256: mismatchedSha256,
      reference: 'synthetic-root-mismatched-fixture',
    })),
  );
  await writeFile(
    mismatchedBetaPath,
    JSON.stringify(makeSyntheticReserveException({
      plugin: BETA_FIXTURE_PLUGIN,
      release: BETA_FIXTURE_RELEASE,
      bytes: expectedTargetBytes,
      sha256: mismatchedSha256,
      reference: 'synthetic-beta-mismatched-fixture',
    })),
  );

  // Disposable root check-registry-bundle rejects without approval and passes with exact relative root approval.
  assert.throws(
    () => execFileSync(process.execPath, [CHECK_BUNDLE_SCRIPT], {
      cwd: disposableRoot, env: releaseFixtureEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }),
    /exceeds internal target of 122880 bytes/,
  );
  const rootCheckOut = execFileSync(process.execPath, [CHECK_BUNDLE_SCRIPT], {
    cwd: disposableRoot,
    env: releaseFixtureEnv({ overrides: { [RESERVE_EXCEPTION_ENV]: rootApprovalRel } }),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const expectedInternalRemaining = INTERNAL_TARGET_BYTES - expectedTargetBytes;
  const expectedRegistryRemaining = REGISTRY_FILE_CEILING_BYTES - expectedTargetBytes;
  assert.match(rootCheckOut, /registry_bundle=pass status=approved-reserve-exception/);
  assert.match(rootCheckOut, new RegExp(`backend_bytes=${expectedTargetBytes}`));
  assert.match(rootCheckOut, new RegExp(`internal_budget_remaining_bytes=${expectedInternalRemaining}`));
  assert.match(rootCheckOut, new RegExp(`registry_capacity_remaining_bytes=${expectedRegistryRemaining}`));
  assert.match(rootCheckOut, /exception_applied=true/);

  // Negative cases: missing root approval, mismatched root digest, root approval leaked directly to beta, and mismatched beta digest all fail closed.
  await assert.rejects(
    preparedBetaArtifact(t, { sourceRoot: disposableRoot, env: releaseFixtureEnv() }),
    /exceeds internal target of 122880 bytes/,
  );
  await assert.rejects(
    preparedBetaArtifact(t, {
      sourceRoot: disposableRoot,
      env: releaseFixtureEnv({ overrides: { [RESERVE_EXCEPTION_ENV]: mismatchedRootRel } }),
    }),
    /exceeds internal target of 122880 bytes/,
  );
  await assert.rejects(
    preparedBetaArtifact(t, {
      sourceRoot: disposableRoot,
      env: releaseFixtureEnv(),
      betaExceptionOverride: join(disposableRoot, rootApprovalRel),
    }),
    rootIdentity.plugin !== BETA_FIXTURE_PLUGIN
      ? new RegExp(`plugin "${rootIdentity.plugin}" does not match "${BETA_FIXTURE_PLUGIN}"`)
      : new RegExp(`release "${rootIdentity.release.replaceAll('.', '\\.')}" does not match "${BETA_FIXTURE_RELEASE.replaceAll('.', '\\.')}"`),
  );
  await assert.rejects(
    preparedBetaArtifact(t, {
      sourceRoot: disposableRoot,
      env: releaseFixtureEnv(),
      betaExceptionOverride: mismatchedBetaPath,
    }),
    /fresh review required/,
  );

  // Positive case: valid scoped root approval allows an ephemeral beta approval for the exact over-target artifact,
  // and the resulting installed beta runtime completes a full guest checkout in workerd.
  const beta = await preparedBetaArtifact(t, {
    sourceRoot: disposableRoot,
    env: releaseFixtureEnv({ overrides: { [RESERVE_EXCEPTION_ENV]: rootApprovalRel } }),
  });
  assert.equal(beta.bytes, expectedTargetBytes);
  assert.equal(beta.sha256, paddedSha256);
  assert.match(beta.output, /status=approved-reserve-exception/);
  assert.match(beta.output, /plugin=dinkus-commerce-beta release=0\.3\.0-beta\.0 artifact=backend\.js/);
  assert.match(beta.output, new RegExp(`backend_bytes=${expectedTargetBytes}`));
  assert.match(beta.output, new RegExp(`internal_budget_remaining_bytes=${expectedInternalRemaining}`));
  assert.match(beta.output, new RegExp(`registry_capacity_remaining_bytes=${expectedRegistryRemaining}`));
  assert.match(beta.output, /exception_applied=true/);

  const state = await runtimeFixture({
    owner: 'r_fjzjvld3ssb4j63o',
    artifactManifest: beta.manifest,
    backendSource: beta.backend,
  });
  t.after(() => state.close());
  assert.deepEqual(state.manifest.allowedHosts, []);
  assert.equal((await state.invokeReadiness()).status, 'supported');
  const { result, token } = await start(state);
  assert.equal(result.ok, true);
  assert.equal(state.requests.length, 1);
  state.setPaid();
  assert.equal((await state.invoke(STATUS, {}, token)).checkout.state, 'paid');
  assert.equal((await state.cartRecords()).length, 1);
});

test('over-target checkout fixture reuses reserve backends unmodified, pads at/below target without crossing target, and rejects above hard ceiling', async t => {
  // Exact internal target (122,880 B): pads only at/below target, adapts target to probe overhead, and rejects over hard ceiling.
  const atTarget = await stageSyntheticSourceRoot(t, INTERNAL_TARGET_BYTES);
  const paddedDefault = await stageOverTargetCheckoutFixture(t, { sourceRoot: atTarget.root });
  assert.equal(paddedDefault.padded, true);
  assert.equal(paddedDefault.bytes, OVER_TARGET_FIXTURE_BYTES);
  const paddedTight = await stageOverTargetCheckoutFixture(t, {
    sourceRoot: atTarget.root,
    preferredTargetBytes: INTERNAL_TARGET_BYTES + 1,
  });
  assert.equal(paddedTight.padded, true);
  assert.ok(paddedTight.bytes > INTERNAL_TARGET_BYTES && paddedTight.bytes <= REGISTRY_FILE_CEILING_BYTES);
  await assert.rejects(
    stageOverTargetCheckoutFixture(t, { sourceRoot: atTarget.root, preferredTargetBytes: REGISTRY_FILE_CEILING_BYTES + 1 }),
    /exceeds EmDash Registry ceiling/,
  );

  // One byte over internal target (122,881 B): crosses into reserve band and reuses original backend unmodified.
  const oneOverTarget = await stageSyntheticSourceRoot(t, INTERNAL_TARGET_BYTES + 1);
  const reusedOneOver = await stageOverTargetCheckoutFixture(t, { sourceRoot: oneOverTarget.root });
  assert.equal(reusedOneOver.padded, false);
  assert.equal(reusedOneOver.bytes, INTERNAL_TARGET_BYTES + 1);
  assert.equal(reusedOneOver.sha256, oneOverTarget.sha256);

  // Very-near-target reserve build (123,999 B): reuses original backend unmodified without probe overhead and completes root + beta approval flow.
  const nearTarget = await stageSyntheticSourceRoot(t, OVER_TARGET_FIXTURE_BYTES - 1);
  const reusedNear = await stageOverTargetCheckoutFixture(t, { sourceRoot: nearTarget.root });
  assert.equal(reusedNear.padded, false);
  assert.equal(reusedNear.bytes, 123_999);
  assert.equal(reusedNear.sha256, nearTarget.sha256);
  const rootIdentity = await readPackagePluginIdentity(reusedNear.disposableRoot);
  const rootApprovalRel = '.tmp/root-123999-exception.json';
  await writeFile(
    join(reusedNear.disposableRoot, rootApprovalRel),
    JSON.stringify(makeSyntheticReserveException({
      plugin: rootIdentity.plugin,
      release: rootIdentity.release,
      bytes: reusedNear.bytes,
      sha256: reusedNear.sha256,
      reference: 'synthetic-near-target-123999',
    })),
  );
  assert.throws(
    () => execFileSync(process.execPath, [CHECK_BUNDLE_SCRIPT], {
      cwd: reusedNear.disposableRoot, env: releaseFixtureEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }),
    /exceeds internal target of 122880 bytes/,
  );
  const rootOut = execFileSync(process.execPath, [CHECK_BUNDLE_SCRIPT], {
    cwd: reusedNear.disposableRoot,
    env: releaseFixtureEnv({ overrides: { [RESERVE_EXCEPTION_ENV]: rootApprovalRel } }),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(rootOut, /registry_bundle=pass status=approved-reserve-exception/);
  assert.match(rootOut, /backend_bytes=123999/);
  await assert.rejects(
    preparedBetaArtifact(t, { sourceRoot: reusedNear.disposableRoot, env: releaseFixtureEnv() }),
    /exceeds internal target of 122880 bytes/,
  );
  const betaNear = await preparedBetaArtifact(t, {
    sourceRoot: reusedNear.disposableRoot,
    env: releaseFixtureEnv({ overrides: { [RESERVE_EXCEPTION_ENV]: rootApprovalRel } }),
  });
  assert.equal(betaNear.bytes, 123_999);
  assert.equal(betaNear.sha256, nearTarget.sha256);
  assert.match(betaNear.output, /status=approved-reserve-exception/);

  // Exact Registry hard ceiling (131,072 B): reused unmodified; 131,073 B rejected immediately.
  const atCeiling = await stageSyntheticSourceRoot(t, REGISTRY_FILE_CEILING_BYTES);
  const reusedCeiling = await stageOverTargetCheckoutFixture(t, { sourceRoot: atCeiling.root });
  assert.equal(reusedCeiling.padded, false);
  assert.equal(reusedCeiling.bytes, REGISTRY_FILE_CEILING_BYTES);
  assert.equal(reusedCeiling.sha256, atCeiling.sha256);

  const overCeiling = await stageSyntheticSourceRoot(t, REGISTRY_FILE_CEILING_BYTES + 1);
  await assert.rejects(
    stageOverTargetCheckoutFixture(t, { sourceRoot: overCeiling.root }),
    /must be within 1\.\.131072/,
  );
});

test('unknown and unregistered beta IDs fail before service contact', async () => {
  for (const owner of ['r_fjzjvld3ssb4j63x', 'r_arbitraryplugin0', 'dinkus-commerce-beta']) {
    const state = await runtimeFixture({ owner });
    try {
      assert.equal((await state.invokeReadiness()).status, 'unavailable');
      assert.equal((await state.invoke(PREPARE)).error.code, 'UNAVAILABLE');
      assert.equal(state.counts.network, 0);
    } finally { await state.close(); }
  }
});

test('beta installation does not inherit stable storage or settings', async t => {
  const directory = await mkdtemp('/tmp/commerce-beta-isolation-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'runtime.db');
  const stable = await runtimeFixture({ databasePath });
  try { assert.equal((await start(stable)).result.ok, true); }
  finally { await stable.close(); }
  const beta = await runtimeFixture({ databasePath, owner: 'r_fjzjvld3ssb4j63o', seed: false, binding: null, keyRing: null, shippingRate: null });
  try {
    assert.deepEqual((await beta.cartRecords()).flatMap(record => record.attempts), []);
    assert.equal(await beta.collections.catalog_items.get('hat'), null);
    assert.equal(await beta.settings.get('checkoutHost'), null);
    assert.equal(await beta.settings.get('host_proof_key'), null);
    assert.equal((await beta.invokeReadiness()).status, 'unavailable');
  } finally { await beta.close(); }
  const restored = await runtimeFixture({ databasePath, seed: false });
  try { assert.equal((await restored.cartRecords()).length, 1); }
  finally { await restored.close(); }
});
