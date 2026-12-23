// The actual compiled default entrypoint in EmDash's real workerd sandbox: its storage, settings and compare-and-set calls all
// come from the real bridge. The store's own server code and Payments are synthetic and live here, on the other side of it.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import BetterSqlite3 from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import { CronAccessImpl, PluginStorageRepository, createSettingsAccess } from 'emdash';
import { OptionsRepository } from 'emdash/internal/plugins/host';
import { WorkerdSandboxRunner } from '@emdash-cms/sandbox-workerd/sandbox';
import { COMMERCE_REGISTRY_RUNTIME_ID } from '../../../dist/features/checkout/index.js';

// A fresh key exists only in this isolated test process. No operator key is read.
process.env.EMDASH_ENCRYPTION_KEY = 'emdash_enc_v1_' + randomBytes(32).toString('base64url');
const artifact = JSON.parse(await readFile(new URL('../../../dist/sandbox/manifest.json', import.meta.url)));
const backend = await readFile(new URL('../../../dist/sandbox/plugin.mjs', import.meta.url), 'utf8');
// The site scheduler as the plugin reaches it through the bridge. A test may make its calls fail or
// wait before they touch the cron table; EmDash's own code still answers every call it lets through.
let schedulerFault = null;
for (const method of ['schedule', 'list']) {
  const original = CronAccessImpl.prototype[method];
  CronAccessImpl.prototype[method] = async function (...args) {
    if (schedulerFault) await schedulerFault(method);
    return original.apply(this, args);
  };
}
export const SITE = 'https://shop.example.test';
export const ADDONS_DOOR = 'checkout/addons/start', HOST_DOOR = 'checkout/host', SESSION_DOOR = 'checkout/session', MONEY_DOOR = 'checkout/financial-event';
/** The payment account the synthetic store is bound to. */
export const HOST_BINDING = { provider: 'stripe', mode: 'test', merchantAccountId: 'acct_synthetic', storeId: 'store_synthetic' };
export const BINDING_REF = 'stripe:test:acct_synthetic:store_synthetic';
/** A key ring made for this process only. */
export const KEY_RING = JSON.stringify({ activeKid: 'v1', keys: { v1: randomBytes(32).toString('hex') } });
export const PROOF_PURPOSE = 'dinkuskit.financial_event.v1';
/**
 * Signs one operation as Payments does: HMAC-SHA256 over the purpose, a newline and the ten fields in key order. Written
 * from the contract with Node's own crypto, never with Commerce's code, so the two sides check each other.
 */
export function signedEvent(evidence, { purpose = PROOF_PURPOSE, ring = KEY_RING, kid = JSON.parse(ring).activeKid, key = JSON.parse(ring).keys[kid] } = {}) {
  const fields = Object.fromEntries(Object.keys(evidence).sort().map(name => [name, evidence[name]]));
  return { evidence, proof: { kid, signature: createHmac('sha256', Buffer.from(key, 'hex')).update(purpose + '\n' + JSON.stringify(fields)).digest('hex') } };
}
/** What Payments knows of one operation on a locked order: the lock's own account and version, and the operation. */
export const operation = ({ orderId, lockVersion, provider, mode, merchantAccountId, storeId, payment }, operationType, providerOpId, amountMinor = Number(payment.total.minor), extra = {}) =>
  ({ amountMinor, currency: payment.total.currency, lockVersion, merchantAccountId, mode, operationType, orderId, provider, providerOpId, storeId, ...extra });
export const FREE_RATE = { configurationId: 'store-rate', revision: 1, mode: 'free', name: 'Shipping' };
export const flatRate = (minor, extra = {}) => ({ ...FREE_RATE, mode: 'flat', amount: { currency: 'USD', minor }, ...extra });

/** Lines merged and sorted the way Commerce saves a cart. */
function mergedLines(lines) {
  if (!Array.isArray(lines)) return lines;
  const merged = new Map();
  for (const line of lines) merged.set(line?.catalogItemId, (merged.get(line?.catalogItemId) ?? 0) + line?.quantity);
  return [...merged].sort(([a], [b]) => String(a).localeCompare(String(b))).map(([catalogItemId, quantity]) => ({ catalogItemId, quantity }));
}

export async function runtimeFixture({
  owner = COMMERCE_REGISTRY_RUNTIME_ID,
  // What the store's own code has set up: its bound payment account, its proof key and the owner's shipping rate. null leaves one unset.
  binding = HOST_BINDING,
  keyRing = KEY_RING,
  shippingRate = FREE_RATE,
  managed = false,
  databasePath = ':memory:',
  seed = true,
  paymentSessionNow = () => Math.floor(Date.now() / 1000),
  artifactManifest = artifact,
  backendSource = backend,
} = {}) {
  const sqlite = new BetterSqlite3(databasePath);
  // Minimal tables match the pinned SDK's options, plugin-storage and cron-task schemas (migration 026).
  // Storage operations below use the real repositories/bridge, never emulated CAS.
  sqlite.exec(`CREATE TABLE IF NOT EXISTS options (name TEXT PRIMARY KEY, value TEXT NOT NULL, revision TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS _plugin_storage (plugin_id TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL,
      data TEXT NOT NULL, revision TEXT NOT NULL DEFAULT '0', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(plugin_id,collection,id));
    CREATE TABLE IF NOT EXISTS _emdash_cron_tasks (id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, task_name TEXT NOT NULL,
      schedule TEXT NOT NULL, is_oneshot INTEGER NOT NULL DEFAULT 0, data TEXT, next_run_at TEXT NOT NULL, last_run_at TEXT,
      status TEXT NOT NULL DEFAULT 'idle', locked_at TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT,
      UNIQUE(plugin_id, task_name));`);
  const counts = { scheduler: 0, network: 0 };
  const db = new Kysely({ dialect: new SqliteDialect({ database: sqlite }), log(event) {
    if (event.level === 'query' && event.query.sql.includes('_emdash_cron_tasks')) counts.scheduler++;
  } });
  const manifest = structuredClone(artifactManifest);
  manifest.id = owner;
  const collections = {};
  for (const [name, spec] of Object.entries(manifest.storage)) {
    collections[name] = new PluginStorageRepository(db, owner, name,
      [...spec.indexes, ...(spec.uniqueIndexes ?? [])]);
    // Real SQL uniqueness matches the SDK's expression-index definition and manifest fields.
    for (const [index, fields] of (spec.uniqueIndexes ?? []).entries()) {
      const fieldList = Array.isArray(fields) ? fields : [fields];
      assert.ok(fieldList.every(field => /^[A-Za-z_][A-Za-z0-9_]*$/.test(field)));
      const expressions = fieldList.map(field => `json_extract(data, '$.${field}')`).join(',');
      sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS "uidx_plugin_${owner}_${name}_${fieldList.join('_')}" ON _plugin_storage(plugin_id,collection,${expressions})`);
    }
  }
  const settings = createSettingsAccess(new OptionsRepository(db), owner, manifest.admin.settingsSchema);
  if (keyRing !== null) await settings.set('host_proof_key', keyRing);
  if (binding !== null) await settings.set('checkoutHost', binding);
  if (shippingRate !== null) await settings.set('shippingRate', shippingRate);
  if (seed) await collections.catalog_items.put('hat', {
    recordKind: 'catalog-item', itemId: 'hat', commandId: 'synthetic-create-hat', sku: 'HAT', skuKey: 'HAT', fulfillment: 'digital',
    creationIntent: { manageStock: managed }, kind: 'simple-product', name: 'Hat', state: 'draft',
    stockManagement: managed ? { mode: 'managed', status: 'active', inventorySkuId: 'sku-synthetic' } : { mode: 'unmanaged' },
    createdAt: new Date().toISOString(),
  });
  if (seed) await collections.catalog_prices.put('hat', { recordKind: 'catalog-price', recordId: 'hat', catalogItemId: 'hat',
    regular: { currency: 'USD', minor: '250' } });
  if (seed) await collections.catalog_manual_availability.put('hat', {
    recordKind: 'catalog-manual-availability', recordId: 'hat', catalogItemId: 'hat', status: 'in-stock' });
  if (seed && managed) await collections.store_inventory_configurations.put('active', {
    recordKind: 'store-inventory-configuration', recordId: 'active', configurationKey: 'active', siteId: 'synthetic-site',
    binding: { providerRef: 'inventory-synthetic', poolId: 'pool-synthetic', defaultFulfillmentLocationId: 'location-synthetic' },
    configuredAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  // requests: each frozen payment request the store's code took to the synthetic Payments, once per checkout.
  const requests = [], sessions = new Map();
  let paid = false, sessionFault = null;
  // Commerce has no network capability; any request it managed to send fails the test and is counted.
  const runner = new WorkerdSandboxRunner({ db, siteInfo: { name: 'Synthetic fixture', url: SITE, locale: 'en' },
    httpFetch: async url => { counts.network++; assert.fail('Commerce called ' + url); }, limits: { wallTimeMs: 15000 } });
  assert.equal(runner.isAvailable(), true, 'actual pinned workerd binary must be available');
  const plugin = await runner.load(manifest, backendSource);
  const call = (route, input = {}, capability, origin = SITE) => plugin.invokeRoute(route, input, {
    url: `${SITE}/_emdash/api/plugins/${owner}/${route}`, method: 'POST',
    headers: { origin, 'sec-fetch-site': 'same-origin', ...(capability ? { 'x-commerce-guest-capability': capability } : {}) },
  });
  /** A private door, as the store's own server code reaches it (nobody signed in) or as someone signed in would. */
  const door = (route, input = {}, user) => plugin.invokeRoute(route, input, { url: `${SITE}/_emdash/api/plugins/${owner}/${route}`, method: 'POST',
    headers: { origin: SITE }, ...(user ? { user } : {}) });
  /** The store's own code after a lock: Payments opens the session (the same one on a repeat) and Commerce attaches it. */
  async function openSession(lock) {
    if (!sessions.has(lock.orderId)) {
      requests.push(structuredClone(lock.payment));
      const now = paymentSessionNow();
      sessions.set(lock.orderId, { sessionId: 'cs_synthetic_' + lock.payment.attemptId,
        redirectUrl: 'https://pay.example.test/synthetic', createdAt: now, expiresAt: now + 1830 });
    }
    if (sessionFault) await sessionFault(lock);
    return door(SESSION_DOOR, { orderId: lock.orderId, lockVersion: lock.lockVersion, outcome: 'open', session: sessions.get(lock.orderId) });
  }
  /** The store's own code brings one signed operation to Commerce's real door. */
  const pay = (lock, operationType, providerOpId, amountMinor, extra, proof) => door(MONEY_DOOR, signedEvent(operation(lock, operationType, providerOpId, amountMinor, extra), proof));
  /** Payments confirms every session the shopper was sent to: a capture for each, signed and carried to the real door. */
  async function settle() {
    for (const { data } of (await collections.checkout_carts.query()).items) for (const [index, { attemptId, phase, session, payment }] of data.attempts.entries()) {
      if (phase !== 'paying' || !session) continue;
      const [provider, mode, merchantAccountId, storeId] = payment.bindingRef.split(':');
      const answer = await pay({ orderId: 'order:' + attemptId, lockVersion: index + 1, provider, mode, merchantAccountId, storeId, payment }, 'capture', 'pi_synthetic');
      assert.deepEqual([answer.result, answer.state], ['applied', 'paid'], JSON.stringify(answer));
    }
  }
  /** A start as the store runs it: lock the checkout, open its session at Payments, attach it, and read the checkout back. */
  async function checkout(route, input, capability, origin) {
    const started = await call(route, input, capability, origin);
    if (!started?.ok || started.checkout.order || started.checkout.redirectUrl) return started;
    const lock = started.lock ?? (await call(ADDONS_DOOR, {}, capability, origin)).lock;
    if (!lock) return started;
    await openSession(lock);
    return { ...started, lock, checkout: (await call('checkout/guest/cart', {}, capability, origin)).checkout };
  }
  // The Registry build has no status route and start takes no lines (commerce-server-cart-20261113):
  // a cart read is the status check, and lines a test hands start are saved to the cart first.
  const invoke = async (route, input = {}, capability, origin = SITE) => {
    if (route === 'checkout/guest/status') {
      if (paid) await settle();
      return call('checkout/guest/cart', {}, capability, origin);
    }
    if (route === ADDONS_DOOR) return checkout(route, input, capability, origin);
    if (route !== 'checkout/guest/start' || !capability || !input || !Object.hasOwn(input, 'lines')) {
      return route === 'checkout/guest/start' ? checkout(route, input, capability, origin) : call(route, input, capability, origin);
    }
    const { lines, ...rest } = input;
    const read = await call('checkout/guest/cart', {}, capability, origin);
    const frozen = read?.checkout?.attemptId && read.checkout.state !== 'released-retry';
    const saved = frozen ? read.checkout.lines.map(({ catalogItemId, quantity }) => ({ catalogItemId, quantity })) : read?.cart?.lines ?? null;
    const same = JSON.stringify(saved) === JSON.stringify(mergedLines(lines));
    if (!same) {
      const written = await call('checkout/guest/cart', { lines, version: read?.cart?.version ?? null }, capability, origin);
      if (written?.ok === false) return written;
    }
    return checkout(route, rest, capability, origin);
  };
  const invokeReadiness = (options = {}) => plugin.invokeRoute('checkout/guest/readiness', undefined, {
    url: options.url ?? `${SITE}/_emdash/api/plugins/${owner}/checkout/guest/readiness`,
    method: 'GET',
    headers: options.headers !== undefined ? options.headers : { origin: SITE },
  });
  /** Every bridge call the plugin makes while `run` lasts, as workerd really sent them: each is one of the sandbox's 30. */
  async function bridgeCalls(run) {
    const made = [], note = request => made.push(request.url.slice(1));
    runner.backingServer.on('request', note);
    try { return { answer: await run(), calls: made }; } finally { runner.backingServer.off('request', note); }
  }
  return { manifest, artifact, runner, plugin, call, invoke, door, pay, settle, bridgeCalls, invokeReadiness, settings, collections, counts, requests, sessions,
    setPaid() { paid = true; },
    /** Run after Payments opened a session and before Commerce hears of it; it may throw, as a crash there would. */
    setSessionFault(fn) { sessionFault = fn; },
    /** Run before each scheduler call the plugin makes; it may throw or wait. Null clears it. */
    setSchedulerFault(fn) { schedulerFault = fn; },
    /** A saved Products page, in the columns EmDash's content read needs. */
    savePage(id, title) {
      sqlite.exec('CREATE TABLE IF NOT EXISTS ec_products (id TEXT PRIMARY KEY, status TEXT, deleted_at TEXT, title TEXT)');
      sqlite.prepare("INSERT INTO ec_products (id, status, title) VALUES (?, 'draft', ?)").run(id, title);
    },
    async cartRecords() { return (await collections.checkout_carts.query()).items.map(item => item.data); },
    /** Every stored row with its revision, so a test can say that nothing was written. */
    rows() { return sqlite.prepare('SELECT collection, id, data, revision FROM _plugin_storage ORDER BY collection, id').all().map(row => ({ ...row })); },
    /** The site scheduler's tasks, as EmDash's cron table holds them. */
    cronTasks() { return sqlite.prepare('SELECT plugin_id, task_name, schedule, enabled FROM _emdash_cron_tasks').all(); },
    async close() { schedulerFault = null; await runner.terminateAll(); await db.destroy(); },
  };
}
