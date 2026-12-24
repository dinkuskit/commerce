// The host seam in the compiled Registry plugin: the store's own code binds the payment account, takes the lock, and
// hands back the session. In-memory storage; tests/integration/registry-checkout-services.test.mjs runs it in workerd.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';

import plugin from '../../../dist/sandbox/plugin.mjs';
import manifest from '../../../dist/sandbox/manifest.json' with { type: 'json' };
import { COMMERCE_CHECKOUT_WAKES_TASK, COMMERCE_REGISTRY_RUNTIME_ID } from '../../../dist/features/checkout/index.js';
import { ordersMemory } from '../../helpers/orders-memory.mjs';
import { syntheticDelivery } from './fixture.mjs';

const SITE = 'https://shop.example.test';
const DOOR = 'checkout/addons/start', HOST = 'checkout/host', SESSION = 'checkout/session', CART = 'checkout/guest/cart', START = 'checkout/guest/start';
const ACCOUNT = { provider: 'stripe', mode: 'test', merchantAccountId: 'acct_synthetic', storeId: 'https://shop.example.test' };
const RING = JSON.stringify({ activeKid: 'v7', keys: { v7: randomBytes(32).toString('hex') } });
const contact = { email: 'shopper@example.test', delivery: syntheticDelivery, billing: syntheticDelivery };
const usd = minor => ({ currency: 'USD', minor });

/** One store. Every storage, settings and scheduler call is counted, as each is one of the 30 a sandboxed call may make. */
function store({ ring = RING, bound = true, rate = { configurationId: 'store-rate', revision: 1, mode: 'flat', amount: usd('500'), name: 'Standard' }, fulfillment = 'physical' } = {}) {
  let calls = 0;
  const counted = target => new Proxy(target, { get: (kept, name) => typeof kept[name] === 'function' ? (...args) => { calls++; return kept[name](...args); } : kept[name] });
  const raw = Object.fromEntries(Object.keys(manifest.storage).map(name => [name, ordersMemory()]));
  const saved = new Map();
  const put = (key, value) => saved.set(key, { value: structuredClone(value), revision: 's' + randomBytes(4).toString('hex') });
  if (ring) put('host_proof_key', ring);
  if (bound) put('checkoutHost', ACCOUNT);
  if (rate) put('shippingRate', rate);
  put('merchantStoreSettings', { recordKind: 'merchant-store-settings', storeCountry: 'US', sellingCountries: ['US'], shippingCountries: ['US'], requirePhoneNumber: false });
  const settings = {
    async get(key) { return structuredClone(saved.get(key)?.value ?? null); },
    async getVersioned(key) { return structuredClone(saved.get(key) ?? null); },
    async set(key, value) { put(key, value); },
    async compareAndSet(key, revision, value) {
      if ((saved.get(key)?.revision ?? null) !== revision) return { applied: false };
      put(key, value);
      return { applied: true, revision: saved.get(key).revision };
    },
  };
  const seed = (name, id, value) => raw[name].compareAndSet(id, null, value);
  seed('catalog_items', 'hat', { recordKind: 'catalog-item', itemId: 'hat', name: 'Hat', sku: 'HAT', skuKey: 'HAT', fulfillment, stockManagement: { mode: 'unmanaged' }, state: 'draft' });
  seed('catalog_prices', 'hat', { recordKind: 'catalog-price', recordId: 'hat', catalogItemId: 'hat', regular: usd('2500') });
  seed('catalog_manual_availability', 'hat', { recordKind: 'catalog-manual-availability', recordId: 'hat', catalogItemId: 'hat', status: 'in-stock' });
  const ctx = {
    plugin: { id: COMMERCE_REGISTRY_RUNTIME_ID, version: '0.0.0' }, site: { url: SITE, name: 'Synthetic store', locale: 'en' }, log: { warn() {} },
    storage: Object.fromEntries(Object.entries(raw).map(([name, rows]) => [name, counted(rows)])), settings: counted(settings),
    // The first call of an isolate also looks for the background check, and registers it when it is missing.
    cron: counted({ async list() { return []; }, async schedule() {} }),
  };
  const call = async (name, input = {}, { key, user, method = 'POST', ...rest } = {}) => {
    calls = 0;
    const request = new Request(`${SITE}/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/${name}`, { method,
      headers: { origin: SITE, 'sec-fetch-site': 'same-origin', ...(key ? { 'x-commerce-guest-capability': key } : {}) } });
    return plugin.routes[name].handler({ input, request, user, ...rest }, ctx);
  };
  const shopper = async () => {
    const key = (await call('checkout/guest/prepare')).capability.capability;
    assert.equal((await call(CART, { lines: [{ catalogItemId: 'hat', quantity: 1 }], version: null }, { key })).ok, true);
    return key;
  };
  return { ctx, raw, settings, call, shopper, saved: key => saved.get(key)?.value, calls: () => calls,
    attempts: () => [...raw.checkout_carts.rows.values()].flatMap(row => row.value.attempts) };
}
const session = (extra = {}) => { const createdAt = Math.floor(Date.now() / 1000); return { sessionId: 'cs_synthetic', redirectUrl: 'https://pay.example.test/1', createdAt, expiresAt: createdAt + 1830, ...extra }; };
const readiness = s => s.call('checkout/guest/readiness', undefined, { method: 'GET' });

test('checkout is unavailable until the store has both its proof key and a bound payment account', async () => {
  for (const options of [{ ring: null }, { bound: false }, { ring: null, bound: false }, { ring: 'not a ring' }, { ring: JSON.stringify({ activeKid: 'v2', keys: {} }) }]) {
    const s = store(options);
    assert.deepEqual(await readiness(s), { schema: 'dinkuskit.commerce.checkout-readiness/v1', status: 'unavailable' });
    const key = await s.shopper();
    for (const route of [START, DOOR]) {
      const refused = await s.call(route, { contact }, { key });
      assert.deepEqual([refused.ok, refused.error.code, 'lock' in refused], [false, 'PAYMENTS_UNAVAILABLE', false], JSON.stringify(options));
    }
    // Nothing is locked, so the shopper can still change the cart.
    assert.deepEqual(s.attempts(), []);
    assert.equal((await s.call(CART, {}, { key })).cart.lines.length, 1);
  }
  const s = store();
  s.settings.set('checkoutHost', { ...ACCOUNT, provider: 'paypal' });
  assert.equal((await readiness(s)).status, 'unavailable', 'a malformed binding is no binding');
});

test('the handshake binds one account, only with a key ring, and writes only a change', async () => {
  const s = store({ bound: false, ring: null });
  const hello = (extra = {}) => s.call(HOST, { contract: 1, ...ACCOUNT, ...extra });
  assert.deepEqual(await hello(), { contract: 1, ready: false });
  assert.equal(s.saved('checkoutHost'), undefined);
  await s.settings.set('host_proof_key', RING);
  // Another contract version is told which one this is, and changes nothing.
  assert.deepEqual(await hello({ contract: 2 }), { contract: 1, ready: false });
  for (const bad of [{ provider: 'paypal' }, { mode: 'sandbox' }, { merchantAccountId: '' }, { merchantAccountId: 'a:b' }, { merchantAccountId: 'a b' }, { storeId: '' }, { storeId: 7 }, { extra: 1 }, { mode: undefined }]) {
    await assert.rejects(hello(bad), error => error.code === 'BAD_HOST_BINDING' && error.status === 400, JSON.stringify(bad));
  }
  assert.equal(s.saved('checkoutHost'), undefined);
  assert.deepEqual(await hello(), { contract: 1, ready: true, kid: 'v7' });
  assert.deepEqual(s.saved('checkoutHost'), ACCOUNT);
  const { revision } = await s.settings.getVersioned('checkoutHost');
  await hello();
  assert.equal((await s.settings.getVersioned('checkoutHost')).revision, revision);
  assert.deepEqual(await readiness(s), { schema: 'dinkuskit.commerce.checkout-readiness/v1', status: 'supported', mode: 'test' });
  await hello({ mode: 'live' });
  assert.equal((await readiness(s)).mode, 'live');
  // The answer names the key, never holds it.
  assert.equal(JSON.stringify(await hello()).includes(JSON.parse(RING).keys.v7), false);
});

test('every host door refuses anyone signed in, before it reads or writes', async () => {
  const s = store();
  for (const [name, input] of [[HOST, { contract: 1, ...ACCOUNT, merchantAccountId: 'acct_other' }], [SESSION, {}], [DOOR, {}], ['fulfillment', { op: 'pending' }]]) {
    assert.deepEqual([plugin.routes[name].public, plugin.routes[name].methods, plugin.routes[name].permission], [false, ['POST'], 'plugins:manage'], name);
    for (const user of [{ id: 'owner', role: 50 }, { id: 'token' }, {}]) await assert.rejects(s.call(name, input, { user }), error => error.code === 'STORE_ONLY' && error.status === 403, name);
  }
  assert.deepEqual(s.saved('checkoutHost'), ACCOUNT);
});

test('the lock is the frozen request with its account and lock version, and only the store\'s door gives it', async () => {
  const s = store(), key = await s.shopper();
  const started = await s.call(DOOR, { contact }, { key });
  assert.equal(started.ok, true, JSON.stringify(started));
  // Payments has not been asked yet: the shopper has nowhere to go until the store attaches a session.
  assert.deepEqual([started.checkout.state, started.checkout.redirectUrl, started.checkout.unavailable.code], ['recoverable-failure', null, 'PAYMENTS_UNAVAILABLE']);
  const [attempt] = s.attempts(), { payment, ...rest } = started.lock;
  assert.deepEqual(rest, { orderId: 'order:' + attempt.attemptId, lockVersion: 1, ...ACCOUNT });
  assert.deepEqual(payment, attempt.payment);
  assert.deepEqual([payment.total, payment.pricing.shipping.charge], [usd('3000'), usd('500')]);
  assert.equal(JSON.stringify(started.lock).includes('shopper@example.test'), false, 'Payments never gets the shopper\'s contact');

  // Prices, rates and the bound account may all change now; the lock does not.
  s.raw.catalog_prices.rows.get('hat').value.regular = usd('9900');
  await s.settings.set('shippingRate', { configurationId: 'store-rate', revision: 2, mode: 'flat', amount: usd('900'), name: 'Dearer' });
  await s.call(HOST, { contract: 1, ...ACCOUNT, merchantAccountId: 'acct_other' });
  for (const input of [{}, { contact }]) assert.deepEqual((await s.call(DOOR, input, { key })).lock, started.lock);
  assert.deepEqual(s.attempts(), [attempt]);
  // A browser's own start and cart read carry no lock.
  assert.equal('lock' in await s.call(START, { contact }, { key }), false);
  assert.equal('lock' in await s.call(CART, {}, { key }), false);
});

test('a checkout started elsewhere, or whose lock answer was lost, gives its lock back to an empty door call', async () => {
  const s = store(), key = await s.shopper();
  const addons = [{ from: 'dinkus-coupons', ref: 'hold-1', codes: ['SAVE'], lines: [{ item: 'hat', price: '2500', qty: 1, off: '100' }] }];
  const first = await s.call(DOOR, { contact, addons }, { key });
  // Without the add-ons it was priced with, a start is refused; an empty call asks for what is there.
  assert.equal((await s.call(DOOR, { contact }, { key })).error.code, 'CHECKOUT_FROZEN');
  assert.deepEqual((await s.call(DOOR, {}, { key })).lock, first.lock);
  const other = await s.shopper();
  assert.equal('lock' in await s.call(START, { contact }, { key: other }), false);
  const recovered = await s.call(DOOR, {}, { key: other });
  assert.equal(recovered.lock.orderId, 'order:' + s.attempts()[1].attemptId);
  // A review token is always checked: only a call with nothing in it skips the start.
  const stale = 'review:' + '0'.repeat(64) + ':1';
  const refused = await s.call(DOOR, { reviewToken: stale }, { key: other });
  assert.deepEqual([refused.error?.code, 'lock' in refused], ['REVIEWED_CART_MISMATCH', false]);
  // With nothing under way there is nothing to give back.
  const fresh = await s.call(DOOR, {}, { key: await s.shopper() });
  assert.equal(fresh.ok, false);
  // A cart key past its date opens nothing, the lock included.
  const past = String(Math.floor(Date.now() / 1000) - 60);
  for (const [, row] of [...s.raw.checkout_carts.rows, ...s.raw.checkout_guest_capabilities.rows]) for (const field of ['cartExpires', 'expiresAt']) if (field in row.value) row.value[field] = past;
  const expired = await s.call(DOOR, {}, { key });
  assert.deepEqual([expired.error?.code, 'lock' in expired], ['CAPABILITY_DENIED', false]);
});

test('attaching the session sends the shopper to it; repeats change nothing and another session is refused', async () => {
  const s = store(), key = await s.shopper();
  const { lock } = await s.call(DOOR, { contact }, { key });
  const { orderId, lockVersion } = lock, opened = session();
  const attach = (extra = {}) => s.call(SESSION, { orderId, lockVersion, outcome: 'open', session: opened, ...extra });
  const answer = { orderId, phase: 'paying', redirectUrl: opened.redirectUrl };
  assert.deepEqual(await attach(), answer);
  const read = await s.call(CART, {}, { key });
  assert.deepEqual([read.checkout.state, read.checkout.redirectUrl, read.checkout.unavailable], ['pending', opened.redirectUrl, null]);
  const kept = s.attempts();
  assert.deepEqual(await attach(), answer);
  assert.deepEqual(s.attempts(), kept);
  await assert.rejects(attach({ session: { ...opened, sessionId: 'cs_other' } }), error => error.code === 'SESSION_REFUSED' && error.status === 409);
  await assert.rejects(attach({ outcome: 'not-created', session: undefined }), /SESSION_REFUSED/, 'a session that exists cannot be not-created');
  assert.deepEqual(s.attempts(), kept);
});

test('no message to the session door can mark an order paid', async () => {
  const s = store(), key = await s.shopper();
  const { lock: { orderId, lockVersion } } = await s.call(DOOR, { contact }, { key });
  const send = input => s.call(SESSION, { orderId, lockVersion, ...input });
  const before = s.attempts();
  for (const input of [{ outcome: 'paid', session: session(), paymentId: 'pi_1' }, { outcome: 'paid', session: session() }, { outcome: 'open', session: session(), paymentId: 'pi_1' },
    { outcome: 'open', session: { ...session(), paymentId: 'pi_1' } }, { outcome: ['paid'], session: session() }, { outcome: 'unknown' }, { outcome: 'open' }, { outcome: 'open', session: null }, { outcome: 'open', session: session({ sessionId: ' ' }) }, { outcome: 'open', session: session({ redirectUrl: ['https://pay.example.test/1'] }) },
    { outcome: 'not-created', session: session() }, { outcome: 'open', session: session(), total: usd('1') }, {}]) {
    await assert.rejects(send(input), error => error.code === 'BAD_SESSION' && error.status === 400, JSON.stringify(input));
  }
  for (const bad of [{ redirectUrl: 'http://pay.example.test' }, { redirectUrl: 'javascript:1' }, { redirectUrl: Object.assign(new URL('https://pay.example.test'), { username: 'someone' }).href }, { redirectUrl: Object.assign(new URL('https://pay.example.test'), { password: 'x' }).href }, { expiresAt: session().createdAt + 60 }, { createdAt: '1000' }]) {
    await assert.rejects(send({ outcome: 'open', session: session(bad) }), /SESSION_REFUSED/, JSON.stringify(bad));
  }
  for (const wrong of [{ orderId: 'order:other' }, { orderId: orderId.slice(6) }, { orderId: null }, { lockVersion: 2 }, { lockVersion: '1' }, { lockVersion: undefined }]) {
    await assert.rejects(send({ outcome: 'open', session: session(), ...wrong }), error => error.code === 'LOCK_NOT_FOUND' && error.status === 404, JSON.stringify(wrong));
  }
  assert.deepEqual(s.attempts(), before);
  await send({ outcome: 'open', session: session() });
  assert.equal(s.attempts()[0].order, undefined);
  assert.equal(s.raw.orders.rows.size, 0);
});

test('a checkout with nothing to pay is not this door\'s to settle', async () => {
  const s = store({ fulfillment: 'digital' }), key = await s.shopper();
  s.raw.catalog_prices.rows.get('hat').value.regular = usd('0');
  const free = await s.call(DOOR, { contact: { email: contact.email, billing: syntheticDelivery } }, { key });
  assert.deepEqual([free.checkout.state, 'lock' in free], ['paid', false]);
  // Leaving the outbox costs the run no more calls than the lock it no longer looks up: a longer cart must still fit in 30.
  assert.deepEqual([s.calls(), [...s.raw.checkout_carts.rows.values()][0].value.outboxKey], [19, undefined]);
  // As a crash between locking and settling a free order would leave it.
  const [row] = s.raw.checkout_carts.rows.values(), [attempt] = row.value.attempts;
  delete attempt.order;
  attempt.phase = 'paying';
  await assert.rejects(s.call(SESSION, { orderId: 'order:' + attempt.attemptId, lockVersion: 1, outcome: 'open', session: session() }), /BAD_SESSION/);
  assert.equal(s.attempts()[0].order, undefined);
});

test('an unpaid end frees the cart, and the retry is a new order with the next lock version', async () => {
  for (const ending of ['expired-unpaid', 'not-created']) {
    const s = store(), key = await s.shopper();
    const { lock } = await s.call(DOOR, { contact }, { key }), opened = session();
    const send = input => s.call(SESSION, { orderId: lock.orderId, lockVersion: lock.lockVersion, ...input });
    if (ending === 'expired-unpaid') await send({ outcome: 'open', session: opened });
    assert.equal((await s.call(CART, { lines: [], version: (await s.call(CART, {}, { key })).cart.version }, { key })).error.code, 'CHECKOUT_FROZEN');
    const ended = { outcome: ending, ...(ending === 'expired-unpaid' ? { session: opened } : {}) };
    assert.deepEqual(await send(ended), { orderId: lock.orderId, phase: 'released', redirectUrl: null });
    assert.equal((await send(ended)).phase, 'released', 'a repeat changes nothing');
    // A late "open" for the ended checkout does not bring it back.
    assert.deepEqual(await send({ outcome: 'open', session: opened }), { orderId: lock.orderId, phase: 'released', redirectUrl: null });
    assert.equal((await s.call(CART, {}, { key })).checkout.state, 'released-retry');
    const retry = await s.call(DOOR, { contact }, { key });
    assert.equal(retry.lock.lockVersion, 2);
    assert.notEqual(retry.lock.orderId, lock.orderId);
    await assert.rejects(send({ outcome: 'open', session: opened, orderId: retry.lock.orderId }), /LOCK_NOT_FOUND/, 'the first lock version does not open the second order');
  }
});

test('a checkout opened before the host seam keeps working: read as before, never locked again, and ended by its first lock version', async () => {
  const s = store(), key = await s.shopper(), opened = session();
  await s.call(DOOR, { contact }, { key });
  // As the hosted relay left one: its own reference and a session Payments opened itself.
  const [row] = s.raw.checkout_carts.rows.values(), [attempt] = row.value.attempts;
  attempt.payment.bindingRef = 'synthetic-binding';
  attempt.session = opened;
  s.raw.checkout_payment_associations.rows.get(attempt.attemptId).value.bindingRef = 'synthetic-binding';
  assert.deepEqual([(await s.call(CART, {}, { key })).checkout.state, (await s.call(CART, {}, { key })).checkout.redirectUrl], ['pending', opened.redirectUrl]);
  assert.equal('lock' in await s.call(DOOR, {}, { key }), false);
  assert.equal((await s.call(SESSION, { orderId: 'order:' + attempt.attemptId, lockVersion: 1, outcome: 'expired-unpaid', session: opened })).phase, 'released');
  assert.equal((await s.call(DOOR, { contact }, { key })).lock.merchantAccountId, ACCOUNT.merchantAccountId);
});

test('a locked checkout can still be found and ended once no account is bound or the key is gone', async () => {
  for (const setting of ['checkoutHost', 'host_proof_key']) {
    const s = store(), key = await s.shopper(), opened = session();
    const { lock } = await s.call(DOOR, { contact }, { key });
    await s.settings.set(setting, null);
    assert.equal((await readiness(s)).status, 'unavailable');
    assert.deepEqual((await s.call(DOOR, {}, { key })).lock, lock);
    const ended = await s.call(SESSION, { orderId: lock.orderId, lockVersion: 1, outcome: 'expired-unpaid', session: opened });
    assert.equal(ended.phase, 'released');
    // The cart is the shopper's again, and no new checkout starts.
    const { cart } = await s.call(CART, {}, { key });
    assert.equal((await s.call(CART, { lines: [{ catalogItemId: 'hat', quantity: 2 }], version: cart.version }, { key })).ok, true);
    for (const input of [{ contact }, {}]) assert.equal((await s.call(DOOR, input, { key })).error.code, 'PAYMENTS_UNAVAILABLE');
  }
});

test('concurrent locks and session answers leave one attempt with one session', async () => {
  const s = store(), key = await s.shopper();
  const started = await Promise.all(Array.from({ length: 5 }, () => s.call(DOOR, { contact }, { key })));
  const locks = started.filter(answer => answer.lock).map(answer => JSON.stringify(answer.lock));
  assert.ok(locks.length >= 1);
  assert.equal(new Set(locks).size, 1);
  assert.equal(s.attempts().length, 1);
  const { orderId, lockVersion } = JSON.parse(locks[0]);
  const answers = await Promise.allSettled(['cs_a', 'cs_b', 'cs_a', 'cs_b'].map(sessionId => s.call(SESSION, { orderId, lockVersion, outcome: 'open', session: session({ sessionId, createdAt: 1000, expiresAt: 2830 }) })));
  assert.ok(answers.some(answer => answer.status === 'fulfilled') && answers.some(answer => answer.status === 'rejected'));
  assert.equal(new Set(answers.filter(answer => answer.status === 'rejected').map(answer => answer.reason.code)).size, 1);
  assert.equal(s.attempts().length, 1);
});

// The shipping rate form on Commerce settings.
const admin = (s, input, role = 50) => s.call('admin', input, { user: { id: 'clerk', role }, ui: { surface: 'admin-page' } });
const load = { type: 'page_load', page: '/settings' };
const rateForm = view => view.blocks.find(block => block.block_id?.startsWith('shipping-rate:'));
const save = (form, values) => ({ type: 'form_submit', action_id: 'shipping.save', block_id: form.block_id, values });

test('the owner sets a flat rate in Commerce settings, and a physical checkout charges it', async () => {
  const s = store({ rate: null }), key = await s.shopper();
  // Without a rate a product that ships cannot be checked out, and Settings says so.
  assert.equal((await s.call(DOOR, { contact }, { key })).ok, false);
  const empty = await admin(s, load);
  assert.match(JSON.stringify(empty), /Shoppers cannot check out products you ship until you save a rate/);
  assert.doesNotMatch(JSON.stringify(empty), /dinkuskit\.com|Connect/i);
  assert.deepEqual(rateForm(empty).fields.map(field => [field.action_id, field.initial_value]), [['name', ''], ['amount', ''], ['freeOver', '']]);
  const saved = await admin(s, save(rateForm(empty), { name: ' Standard  shipping ', amount: '$5.50', freeOver: '50' }));
  assert.deepEqual(saved.toast, { type: 'success', message: 'Shipping rate saved' });
  assert.deepEqual(s.saved('shippingRate'), { configurationId: 'store-rate', revision: 1, name: 'Standard shipping', mode: 'flat', amount: usd('550'), freeOver: usd('5000') });
  assert.match(JSON.stringify(saved), /Standard shipping: \$5\.50, free over \$50\.00\./);
  assert.deepEqual(rateForm(saved).fields.map(field => field.initial_value), ['Standard shipping', '5.50', '50.00']);
  const { lock } = await s.call(DOOR, { contact }, { key });
  assert.deepEqual([lock.payment.pricing.shipping, lock.payment.total], [{ configurationId: 'store-rate', revision: 1, mode: 'flat', charge: usd('550') }, usd('3050')]);

  // Two hats pass the amount that ships free.
  const two = (await s.call('checkout/guest/prepare')).capability.capability;
  await s.call(CART, { lines: [{ catalogItemId: 'hat', quantity: 2 }], version: null }, { key: two });
  assert.deepEqual((await s.call(DOOR, { contact }, { key: two })).lock.payment.pricing.shipping, { configurationId: 'store-rate', revision: 1, mode: 'free', charge: usd('0') });
});

test('a rate change asks a shopper who reviewed the old one to review again, and 0 ships free', async () => {
  const s = store(), key = await s.shopper();
  const { reviewToken } = await s.call(CART, {}, { key });
  const form = rateForm(await admin(s, load));
  await admin(s, save(form, { name: '', amount: '0', freeOver: '' }));
  assert.deepEqual(s.saved('shippingRate'), { configurationId: 'store-rate', revision: 2, name: 'Shipping', mode: 'free' });
  assert.equal((await s.call(DOOR, { contact, reviewToken }, { key })).error.code, 'REVIEWED_CART_MISMATCH');
  const { reviewToken: fresh } = await s.call(CART, {}, { key });
  assert.equal((await s.call(DOOR, { contact, reviewToken: fresh }, { key })).lock.payment.total.minor, '2500');
});

test('an unusable saved rate closes physical checkout but never Settings, and the owner saves over it', async () => {
  for (const rate of ['x', { mode: 'flat', amount: '500', revision: 1, name: 'A' }, { mode: 'flat', revision: 1, name: 'A' }, { mode: 'free', revision: '1', name: 'A' }, { mode: 'flat', amount: usd('5'), freeOver: 7, revision: 1, name: 'A' }]) {
    const s = store({ rate }), key = await s.shopper();
    assert.equal((await s.call(DOOR, { contact }, { key })).ok, false);
    const form = rateForm(await admin(s, load));
    assert.equal((await admin(s, save(form, { name: 'Fixed', amount: '5', freeOver: '' }))).toast.type, 'success');
    assert.equal(s.saved('shippingRate').revision, 1);
    assert.equal((await s.call(DOOR, { contact }, { key })).lock.payment.total.minor, '3000');
  }
});

test('a refused rate saves nothing and keeps what was typed', async () => {
  const s = store(), form = rateForm(await admin(s, load)), before = s.saved('shippingRate');
  for (const [values, words] of [[{ name: 'A', amount: 'five', freeOver: '' }, /Rate: enter a dollar amount/], [{ name: 'A', amount: '', freeOver: '' }, /Rate: enter an amount/],
    [{ name: 'A', amount: '-1', freeOver: '' }, /Rate: enter a dollar amount/], [{ name: 'A', amount: '5', freeOver: '0' }, /Free over: enter more than 0/], [{ name: 'A', amount: '5', freeOver: '1.234' }, /Free over: enter a dollar amount/]]) {
    const refused = await admin(s, save(form, values));
    assert.equal(refused.toast.type, 'error');
    assert.match(refused.toast.message, words);
    assert.deepEqual(rateForm(refused).fields.map(field => field.initial_value), [values.name, values.amount, values.freeOver]);
  }
  // A form drawn before someone else's save changes nothing.
  await admin(s, save(form, { name: 'New', amount: '7', freeOver: '' }));
  const stale = await admin(s, save(form, { name: 'Old', amount: '6', freeOver: '' }));
  assert.match(stale.toast.message, /changed since you opened this page/);
  assert.equal(s.saved('shippingRate').amount.minor, '700');
  // Editors set rates as they set prices; nobody below them does.
  const current = rateForm(await admin(s, load));
  assert.equal((await admin(s, save(current, { name: 'E', amount: '8', freeOver: '' }), 40)).toast.type, 'success');
  assert.equal((await admin(s, save(rateForm(await admin(s, load)), { name: 'A', amount: '9', freeOver: '' }), 30)).toast.type, 'error');
  assert.equal(s.saved('shippingRate').amount.minor, '800');
  assert.notDeepEqual(before, s.saved('shippingRate'));
});

test('each checkout and settings call stays within the 30 calls a sandboxed plugin may make', async () => {
  const s = store(), key = await s.shopper(), spent = {};
  const note = name => { spent[name] = s.calls(); };
  const addons = [{ from: 'dinkus-coupons', lines: [{ item: 'hat', price: '2500', qty: 1, off: '100' }] }];
  const { lock } = await s.call(DOOR, { contact, addons }, { key }); note('lock');
  await s.call(DOOR, {}, { key }); note('lock again');
  await s.call(SESSION, { orderId: lock.orderId, lockVersion: 1, outcome: 'open', session: session() }); note('session');
  await s.call(CART, {}, { key }); note('cart');
  await s.call(HOST, { contract: 1, ...ACCOUNT, mode: 'live' }); note('host');
  await admin(s, load); note('settings');
  await admin(s, save(rateForm(await admin(s, load)), { name: 'A', amount: '5', freeOver: '' })); note('save rate');
  const heaviest = Math.max(...Object.values(spent));
  // Two more are the scheduler's, on an isolate's first call.
  assert.ok(heaviest + 2 <= 30, JSON.stringify(spent));
  const began = s.calls();
  await plugin.hooks.cron.handler({ name: COMMERCE_CHECKOUT_WAKES_TASK }, s.ctx);
  assert.ok(s.calls() - began <= 30);
});
