// A Commerce 0.9.0 store updated to this build, on real D1 (workerd's own, through wrangler) and a real EmDash runtime:
// EmDash's migrations and index sync, this build's Registry bundle in its sandbox, and EmDash's own scheduler. The store's
// rows were written by 0.9.0's own bundle (tests/fixtures/commerce-0.9.0/capture.mjs) and go in unchanged but for their
// dates, which move to today so its carts are as old as they were.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SqliteAdapter, SqliteQueryCompiler } from 'kysely';
import { getPlatformProxy } from 'wrangler';
import { createSandboxRunner } from '@emdash-cms/sandbox-workerd/sandbox';
import descriptor from '../../dist/sandbox/index.mjs';
import { ADDONS_DOOR, HOST_BINDING, HOST_DOOR, KEY_RING, MONEY_DOOR, SESSION_DOOR, SITE, operation, signedEvent } from '../features/checkout/registry-runtime.mjs';
import { syntheticDelivery } from '../features/checkout/fixture.mjs';

registerHooks({
  resolve: (specifier, context, next) => specifier.startsWith('virtual:emdash/') ? { url: 'data:text/javascript,export const devServer = false; export default undefined;', shortCircuit: true } : next(specifier, context),
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.includes('/node_modules/emdash/dist/') || !loaded.source) return loaded;
    return { ...loaded, source: String(loaded.source).replaceAll('import.meta.env', '({ DEV: false, PROD: true })') };
  },
});
const { EmDashRuntime } = await import('emdash/internal/plugin-test-runtime');
const { PluginStorageRepository, createSettingsAccess, isEncryptedPluginSetting } = await import('emdash');
const { OptionsRepository } = await import('emdash/internal/plugins/host');

const code = readFileSync(new URL('../../dist/sandbox/plugin.mjs', import.meta.url), 'utf8');
const text = readFileSync(new URL('../fixtures/commerce-0.9.0/store.json', import.meta.url), 'utf8');
const DAY = 86_400, moved = Math.floor(Date.now() / 1000) - Math.floor(Date.parse(JSON.parse(text).capturedAt) / 1000);
/** The same rows `seconds` later: every ISO time and every time in whole seconds moves together. */
const later = (value, seconds) => value.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, at => new Date(Date.parse(at) + seconds * 1000).toISOString())
  .replace(/\b1[78]\d{8}\b/g, at => String(+at + seconds));
const old = JSON.parse(later(text, moved)), ID = old.pluginId;
const OWNER = { id: 'owner', email: 'owner@shop.example.test', name: 'Owner', role: 50, createdAt: new Date() };

/** Kysely over a D1 binding, as EmDash's Cloudflare adapter runs it: no transactions. `log` gets every statement. */
const d1Dialect = (db, log) => ({
  createAdapter: () => new SqliteAdapter(), createQueryCompiler: () => new SqliteQueryCompiler(),
  // D1 lets nobody read the columns of its own `_cf_` tables, so they are left out.
  createIntrospector: () => ({ getSchemas: async () => [], getMetadata: async () => ({ tables: [] }), async getTables() {
    const { results } = await db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all();
    return Promise.all(results.map(async ({ name, type }) => ({ name, isView: type === 'view', isForeign: false,
      columns: (await db.prepare('SELECT * FROM pragma_table_info(?)').bind(name).all()).results.map(column => ({ name: column.name, dataType: column.type, isNullable: !column.notnull, isAutoIncrementing: false, hasDefaultValue: column.dflt_value != null })) })));
  } }),
  createDriver() {
    const none = async () => { throw new Error('Transactions are not supported yet.'); };
    const connection = {
      async executeQuery({ sql, parameters }) {
        log.push({ sql, parameters });
        const { results, meta } = await db.prepare(sql).bind(...parameters).all();
        return { rows: results ?? [], insertId: meta.last_row_id === undefined ? undefined : BigInt(meta.last_row_id), numAffectedRows: BigInt(meta.changes ?? 0) };
      },
      streamQuery() { throw new Error('D1 does not stream'); },
    };
    return { init: async () => {}, acquireConnection: async () => connection, beginTransaction: none, commitTransaction: none, rollbackTransaction: none, releaseConnection: async () => {}, destroy: async () => {} };
  },
});

test('a 0.9.0 store on D1 updates to this build with its settings, orders and carts intact, and carries on', async t => {
  const proxy = await getPlatformProxy({ configPath: fileURLToPath(new URL('../fixtures/d1/wrangler.jsonc', import.meta.url)), persist: false });
  t.after(() => proxy.dispose());
  const d1 = proxy.env.DB, log = [], sent = [];
  /** EmDash on this database, with one release of Commerce installed. */
  const boot = async entry => {
    const runtime = await EmDashRuntime.create({
      config: { siteUrl: SITE, database: { entrypoint: `commerce-upgrade-${crypto.randomUUID()}`, type: 'sqlite', config: {} } }, siteInfo: { url: SITE },
      plugins: [], sandboxEnabled: true, sandboxedPluginEntries: [{ ...entry, id: ID }],
      createSandboxRunner: options => createSandboxRunner({ ...options, httpFetch: async url => { sent.push(String(url)); throw new Error('no network'); } }),
      createDialect: () => d1Dialect(d1, log), createStorage: null, createScheduler: null,
    });
    assert.equal(await runtime.ensureStorageIndexesSynced(), true, 'every declared index is made');
    return runtime;
  };
  const all = async (sql, ...values) => (await d1.prepare(sql).bind(...values).all()).results;
  /** The indexes SQLite itself has for the plugin, as `collection.field`. */
  const indexes = async () => (await all(`SELECT i.collection, i.fields FROM _plugin_indexes i JOIN sqlite_master m ON m.type = 'index' AND m.name = i.index_name WHERE i.plugin_id = ?`, ID))
    .map(({ collection, fields }) => `${collection}.${[JSON.parse(fields)].flat().join('+')}`);
  const stored = () => all('SELECT collection, id, data, revision FROM _plugin_storage WHERE plugin_id = ? ORDER BY collection, id', ID);

  // The 0.9.0 store: its declared storage and its rows. An expired cart and an expired checkout are 31 days older.
  const before = await boot({ ...descriptor, version: '0.9.0', storage: old.storage, routes: [], hooks: [], code: 'export default { hooks: {}, routes: {} };' });
  const had = await indexes();
  for (const added of ['checkout_carts.outboxKey', 'orders.shipKey', 'orders.refundedKey', 'orders.trackKey']) assert.equal(had.includes(added), false, added);
  const aged = new Set([old.carts.expired, old.carts['expired-paying']]);
  const insert = (table, row) => d1.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).bind(...Object.values(row));
  await d1.batch([
    ...old.rows.map(row => insert('_plugin_storage', aged.has(row.id) || aged.has(JSON.parse(row.data).cartId) ? { ...row, data: later(row.data, -31 * DAY) } : row)),
    ...old.options.map(row => insert('options', row)), ...old.cron.map(row => insert('_emdash_cron_tasks', row)),
  ]);
  // Connect's encrypted secret, saved by EmDash as 0.9.0 declared it.
  const options = new OptionsRepository(before.db);
  await createSettingsAccess(options, ID, { connection: { type: 'secret', label: 'DinkusKit connection' } }).set('connection', 'synthetic');
  assert.ok(isEncryptedPluginSetting(await options.get(`plugin:${ID}:settings:connection`)));
  const kept = await stored();
  assert.equal(kept.length, old.rows.length);
  await before.shutdown();

  // This build, on the same database. Starting it adds its indexes and changes no row.
  const runtime = await boot({ ...descriptor, code });
  t.after(() => runtime.shutdown());
  const has = await indexes();
  assert.deepEqual(has.filter(name => !had.includes(name)).sort(), ['checkout_carts.outboxKey', 'orders.refundedKey', 'orders.shipKey', 'orders.trackKey']);
  assert.deepEqual(had.filter(name => !has.includes(name)), []);
  assert.deepEqual(await stored(), kept);
  const collection = name => new PluginStorageRepository(runtime.db, ID, name, descriptor.storage[name].indexes);
  const orders = collection('orders'), carts = collection('checkout_carts');
  const call = async (route, body, { user, key } = {}) => {
    const answer = await runtime.handlePluginApiRoute(ID, 'POST', route, new Request(`${SITE}/_emdash/api/plugins/${ID}/${route}`, { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', origin: SITE, 'sec-fetch-site': 'same-origin', ...(key ? { 'x-commerce-guest-capability': key } : {}) } }), user);
    assert.equal(answer.success, true, JSON.stringify(answer.error));
    return answer.data;
  };
  const admin = body => call('admin', body, { user: OWNER });
  /** One pass of EmDash's scheduler, with the background check due. */
  const minute = async () => {
    await d1.prepare("UPDATE _emdash_cron_tasks SET next_run_at = '2026-01-01T00:00:00.000Z' WHERE plugin_id = ?").bind(ID).run();
    assert.equal((await runtime.runScheduledTasksWithStats()).processed, 1);
  };

  // Every order is there once, as it was: its number, status, tracking and paid copy.
  const list = () => call('orders', { action: 'list' }, { user: OWNER });
  const names = Object.keys(old.orders), first = await list();
  assert.deepEqual(first.orders.map(({ orderId, number, status }) => [names.find(name => old.orders[name] === orderId), number, status]), [
    ['sent', 1001, 'processing'], ['labeled', 1002, 'completed'], ['completed-unsent', 1003, 'completed'], ['processing', 1004, 'processing'], ['digital', 1005, 'processing'], ['completed', 1006, 'completed']]);
  const paidCopies = async () => (await orders.query({ limit: 100 })).items.map(({ id, data }) => [id, data.number, data.paidOrder]);
  const history = await paidCopies();
  assert.match(JSON.stringify(await admin({ type: 'block_action', page: '/orders', action_id: 'orders.open:' + encodeURIComponent(old.orders.labeled) })), /9400 SYNTHETIC/);

  // The settings read as saved. Without a shipping rate the hat cannot be checked out; saving one is all it takes.
  const settings = JSON.stringify(await admin({ type: 'page_load', page: '/settings' }));
  assert.match(settings, /"action_id":"hideOutOfStock"[^}]*"initial_value":true/);
  assert.match(settings, /"action_id":"catalog"[^}]*"initial_value":false/);
  assert.match(settings, /Not set\. Shoppers cannot check out products you ship until you save a rate/);
  await createSettingsAccess(new OptionsRepository(runtime.db), ID, descriptor.settingsSchema).set('host_proof_key', KEY_RING);
  assert.equal((await call(HOST_DOOR, { contract: 1, ...HOST_BINDING })).ready, true);
  const contact = { email: 'returning@example.test', delivery: syntheticDelivery, billing: syntheticDelivery }, { browsing, paying, processing } = old.shoppers;
  const cart = key => call('checkout/guest/cart', {}, { key });
  assert.deepEqual((await cart(browsing)).cart.lines.map(({ catalogItemId, quantity }) => [catalogItemId, quantity]), [['hat', 2]]);
  const refused = await call(ADDONS_DOOR, { contact }, { key: browsing });
  assert.deepEqual([refused.ok, refused.error?.code, (await carts.get(old.carts.browsing)).attempts], [false, 'UNAVAILABLE', []]);
  const form = JSON.stringify(await admin({ type: 'page_load', page: '/settings' })).match(/"block_id":"(shipping-rate:[^"]*)"/)[1];
  assert.equal((await admin({ type: 'form_submit', page: '/settings', action_id: 'shipping.save', block_id: form, values: { name: 'Standard', amount: '5', freeOver: '' } })).toast.message, 'Shipping rate saved');

  // Orders 0.9.0 kept wait for Ship when Ship does not have them as they are now, and nothing else does.
  const pending = async () => (await call('fulfillment', { op: 'pending' })).orders;
  const seen = new Map();
  for (let time = 0; time < 4; time++) {
    const waiting = await pending();
    for (const order of waiting) { assert.equal(seen.has(order.orderId), false, 'offered once'); seen.set(order.orderId, order); }
    await call('fulfillment', { op: 'settle', taken: waiting.map(({ orderId, version }) => ({ orderId, version })) });
  }
  assert.deepEqual([...seen.values()].map(({ orderId, number, version, status }) => [names.find(name => old.orders[name] === orderId), number, version, status]).sort(),
    [['completed-unsent', 1003, 2, 'completed'], ['processing', 1004, 1, 'processing']]);
  const label = { eventId: 'lbl_after_update', orderId: old.orders.processing, version: 1, carrier: 'USPS', tracking: '9400 AFTER' };
  assert.deepEqual(await call('fulfillment', { op: 'settle', labels: [label] }), { done: ['lbl_after_update'] });
  assert.equal((await orders.get(old.orders.processing)).completed.tracking, '9400 AFTER');

  // The background check runs over the 0.9.0 carts: the expired one goes, the expired checkout keeps its attempt, and paid carts and open ones stay.
  await minute();
  assert.deepEqual((await all('SELECT schedule, status FROM _emdash_cron_tasks WHERE plugin_id = ?', ID)), [{ schedule: '* * * * *', status: 'idle' }]);
  assert.equal(await carts.get(old.carts.expired), null);
  const lapsed = await carts.get(old.carts['expired-paying']);
  assert.deepEqual([lapsed.cart, lapsed.attempts.map(({ phase }) => phase)], [undefined, ['paying']]);
  assert.equal((await carts.query({ limit: 100 })).items.length, old.rows.filter(row => row.collection === 'checkout_carts').length - 1);
  assert.equal((await cart(processing)).checkout.order.orderId, old.orders.processing);

  // A checkout left open on the old payment page still opens, and a payment that arrives for it is reviewed and makes no order.
  const open = (await cart(paying)).checkout;
  assert.equal(open.state, 'pending');
  const late = await call(MONEY_DOOR, signedEvent(operation({ orderId: 'order:' + open.attemptId, lockVersion: 1, ...HOST_BINDING, payment: { total: open.total } }, 'capture', 'pi_late')));
  assert.equal(late.result, 'review', JSON.stringify(late));
  assert.equal((await list()).total, 6);

  // The shopper with a 0.9.0 cart checks out and pays, and a run that dies before Orders hears is finished by the next minute.
  const started = await call(ADDONS_DOOR, { contact }, { key: browsing });
  assert.equal(started.ok, true, JSON.stringify(started));
  const { lock } = started;
  assert.deepEqual([lock.payment.pricing.shipping.charge.minor, lock.payment.total.minor], ['500', '1000']);
  const now = Math.floor(Date.now() / 1000);
  await call(SESSION_DOOR, { orderId: lock.orderId, lockVersion: lock.lockVersion, outcome: 'open', session: { sessionId: 'cs_synthetic', redirectUrl: 'https://pay.example.test/synthetic', createdAt: now, expiresAt: now + 1830 } });
  const crashes = ['get', 'getVersioned', 'compareAndSet'].map(method => {
    const real = PluginStorageRepository.prototype[method];
    return t.mock.method(PluginStorageRepository.prototype, method, function (...args) {
      if (this.collection === 'orders') throw new Error('synthetic crash');
      return real.apply(this, args);
    });
  });
  assert.equal((await call(MONEY_DOOR, signedEvent(operation(lock, 'capture', 'pi_synthetic')))).state, 'paid');
  crashes.forEach(({ mock }) => mock.restore());
  assert.equal(await orders.get(lock.orderId), null);
  assert.equal((await carts.query({ where: { outboxKey: { gt: '' } } })).items.length, 1);
  await minute(); await minute();
  assert.equal((await orders.get(lock.orderId)).number, 1007);
  assert.deepEqual((await carts.query({ where: { outboxKey: { gt: '' } } })).items, []);
  assert.deepEqual((await pending()).map(({ number }) => number).sort(), [1004, 1007], 'the new order, and that the labeled one is Completed');

  // Still every order once, with the paid copy 0.9.0 kept.
  await admin({ type: 'page_load', page: '/orders' });
  assert.deepEqual((await paidCopies()).filter(([id]) => id !== lock.orderId), history);
  assert.equal((await list()).total, 7);
  assert.deepEqual(sent, [], 'nothing was called');

  // The largest settle, naming 200 orders, reads them within D1's 100 bound values to a statement.
  const from = log.length, unknown = (kind, extra) => Array.from({ length: 100 }, (_, i) => ({ orderId: `order:${kind}-${i}`, version: 1, ...extra?.(i) }));
  assert.equal((await call('fulfillment', { op: 'settle', labels: unknown('labeled', i => ({ eventId: 'lbl_' + i })), taken: unknown('taken') })).done.length, 100);
  const reads = log.slice(from).filter(({ parameters }) => parameters.some(value => /^order:(labeled|taken)-/.test(value))).map(({ parameters }) => parameters.length);
  assert.ok(reads.length > 0 && reads.every(count => count <= 100), reads.join());
  t.diagnostic('largest settle on D1, values bound per statement: ' + reads.join(', '));

  // D1 answers the new lists from the new indexes, for the very statements the plugin runs in one more minute, those that find nothing included.
  const last = log.length;
  await minute(); await pending();
  for (const [table, field, test] of [['checkout_carts', 'outboxKey', '>'], ['orders', 'shipKey', '>'], ['orders', 'shipKey', 'IS NULL']]) {
    const { sql, parameters } = log.slice(last).find(entry => entry.sql.includes(`(json_extract(data, '$.${field}') ${test}`) && entry.parameters.includes(table));
    const plan = (await all('EXPLAIN QUERY PLAN ' + sql, ...parameters)).map(({ detail }) => detail).join('; ');
    assert.match(plan, new RegExp(`USING INDEX \\S*_${field} `), plan);
    t.diagnostic(`${table}.${field} ${test}: ${plan.split(';')[0]}`);
  }
  t.diagnostic(`rows ${old.rows.length} unchanged by the update; orders ${history.length} kept + 1 new; carts ${Object.keys(old.carts).length}, 1 expired and removed; outside calls ${sent.length}`);
});
