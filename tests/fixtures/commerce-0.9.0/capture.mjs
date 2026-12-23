// Writes store.json: every row a Commerce 0.9.0 store holds, made by 0.9.0's own Registry bundle in workerd on EmDash's
// real storage bridge, through the test harness that shipped in the same tag. Nothing here writes a cart or an order.
//   In a checkout of tag v0.9.0: npm ci && npm run build
//   Here: node tests/fixtures/commerce-0.9.0/capture.mjs <that checkout>
// Everyone and everything in it is synthetic. The encrypted Connect secret is left out; the test that reads this saves its own.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import BetterSqlite3 from 'better-sqlite3';
import { isEncryptedPluginSetting } from 'emdash';

const from = resolve(process.argv[2] ?? assert.fail('Name a built checkout of v0.9.0'));
const old = path => import(pathToFileURL(join(from, path)).href);
const { version } = JSON.parse(await readFile(join(from, 'package.json'), 'utf8'));
assert.equal(version, '0.9.0');
const { SHIP, SITE, configuration, runtimeFixture, shipCredential } = await old('tests/features/checkout/registry-runtime.mjs');
const { saveMerchantStoreSettings } = await old('dist/features/store-settings/index.js');
const { COMMERCE_CHECKOUT_WAKES_TASK } = await old('dist/features/checkout/index.js');
const { syntheticDelivery } = await old('tests/features/checkout/fixture.mjs');

const directory = await mkdtemp(join(tmpdir(), 'commerce-0-9-0-')), databasePath = join(directory, 'store.db');
let labels = [];
const state = await runtimeFixture({ databasePath, config: { ...configuration(), ship: SHIP }, shipPass: await shipCredential(), shipService: async (url, init) => {
  const path = new URL(url).pathname;
  if (path === '/v1/labels') return Response.json(labels);
  if (path !== '/v1/labels/ack') return Response.json({ received: true });
  const { eventId } = JSON.parse(new TextDecoder().decode(init.body));
  labels = labels.filter(label => label.eventId !== eventId);
  return Response.json({ acknowledged: true });
} });
const signedIn = (route, input) => state.plugin.invokeRoute(route, input, { url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/${route}`,
  method: 'POST', user: { id: 'owner', role: 50 }, ui: { surface: 'admin-page' } });
const minute = () => state.plugin.invokeHook('cron', { name: COMMERCE_CHECKOUT_WAKES_TASK });

// The owner's settings, a hat that ships and an ebook that does not.
await saveMerchantStoreSettings(state.settings, { expectedRevision: null, storeCountry: 'US' });
assert.equal((await signedIn('admin', { type: 'form_submit', page: '/settings', action_id: 'settings.save', values: { hideOutOfStock: true, catalog: false } })).toast.type, 'success');
const { catalog_items: items, catalog_prices: prices, catalog_manual_availability: stock } = state.collections;
const hat = await items.get('hat');
await items.put('ebook', { ...hat, itemId: 'ebook', commandId: 'synthetic-create-ebook', sku: 'EBOOK', skuKey: 'EBOOK', name: 'Ebook' });
await prices.put('ebook', { ...await prices.get('hat'), recordId: 'ebook', catalogItemId: 'ebook' });
await stock.put('ebook', { ...await stock.get('hat'), recordId: 'ebook', catalogItemId: 'ebook' });
await items.put('hat', { ...hat, fulfillment: 'physical', weightOz: 4.5 });

const billing = { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' };
const keys = {};
/** A shopper with a saved cart; `checkout` sends them to the hosted payment page. */
async function shopper(name, item = 'hat', checkout = true) {
  const key = keys[name] = (await state.invoke('checkout/guest/prepare')).capability.capability;
  assert.equal((await state.invoke('checkout/guest/cart', { lines: [{ catalogItemId: item, quantity: 2 }], version: null }, key)).ok, true);
  if (!checkout) return key;
  const started = await state.invoke('checkout/guest/start', { contact: { email: `${name}@example.test`, billing, ...(item === 'hat' ? { delivery: syntheticDelivery } : {}) } }, key);
  assert.equal(started.ok, true, JSON.stringify(started));
  return key;
}
const orders = {};
async function paid(name, item) {
  const { checkout } = await state.invoke('checkout/guest/status', {}, await shopper(name, item));
  assert.equal(checkout.state, 'paid');
  return orders[name] = checkout.order.orderId;
}
const complete = (orderId, version) => signedIn('orders', { action: 'complete', orderId, version, carrier: 'USPS', tracking: '9400 BY HAND' });

// Unpaid carts: saved only, waiting on the hosted payment page, and one of each the test makes 31 days older.
await shopper('browsing', 'hat', false);
await shopper('expired', 'hat', false);
await shopper('paying');
await shopper('expired-paying');
state.setPaid();
// Ship took these: one waits for its label, one got it, one was completed by hand after Ship stopped answering.
await paid('sent'); await paid('labeled'); await paid('completed-unsent');
await minute();
labels = [{ eventId: 'lbl_synthetic_1', orderId: orders.labeled, version: 1, carrier: 'USPS', tracking: '9400 SYNTHETIC' }];
await minute();
state.setPass('ship:orders', null);
assert.equal((await complete(orders['completed-unsent'], 1)).result, 'saved');
// Ship never heard of these.
await paid('processing'); await paid('digital', 'ebook'); await paid('completed');
assert.equal((await complete(orders.completed, 1)).result, 'saved');

// The guest cart keys of the shoppers who come back after the upgrade.
const shoppers = { browsing: keys.browsing, paying: keys.paying, processing: keys.processing };
const carts = {};
for (const [name, key] of Object.entries(keys)) carts[name] = (await state.collections.checkout_guest_capabilities.get(key.split('.')[0])).cartId;
const { manifest } = state;
await state.close();
const db = new BetterSqlite3(databasePath, { readonly: true });
const rows = table => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2, 3`).all();
const options = rows('options').filter(({ name }) => !name.endsWith(':connection'));
assert.ok(options.every(({ value }) => !isEncryptedPluginSetting(JSON.parse(value))), 'no encrypted setting is kept');
const store = { version, capturedAt: new Date().toISOString(), pluginId: manifest.id, storage: manifest.storage, shoppers, carts, orders,
  options, rows: rows('_plugin_storage'), cron: rows('_emdash_cron_tasks') };
db.close();
await rm(directory, { recursive: true, force: true });
await writeFile(new URL('store.json', import.meta.url), JSON.stringify(store, null, 1) + '\n');
console.log(`commerce_0_9_0_store=captured rows=${store.rows.length} orders=${Object.keys(orders).length} carts=${store.rows.filter(row => row.collection === 'checkout_carts').length}`);
process.exit(0);
