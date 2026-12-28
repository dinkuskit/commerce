import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac, randomBytes } from 'node:crypto';

import plugin from '../../../dist/sandbox/plugin.mjs';
import manifest from '../../../dist/sandbox/manifest.json' with { type: 'json' };
import {
  attachCheckoutSession,
  COMMERCE_REGISTRY_RUNTIME_ID,
  createCheckoutPaymentAssociationPort,
  FINANCIAL_EVENT_PURPOSE,
  GuestCheckoutError,
} from '../../../dist/features/checkout/index.js';
import { remindCarts } from '../../../dist/features/checkout/remind.js';
import { ordersMemory } from '../../helpers/orders-memory.mjs';
import { syntheticDelivery } from './fixture.mjs';

const SITE = 'https://shop.example.test';
const HOST = 'checkout/host', CART = 'checkout/guest/cart', DOOR = 'checkout/addons/start', CANCEL = 'checkout/cancel', SESSION = 'checkout/session', FINANCIAL = 'checkout/financial-event';
const KEY_HEX = randomBytes(32).toString('hex');
const RING = JSON.stringify({ activeKid: 'v1', keys: { v1: KEY_HEX } });
const CAPS_FULL = { paymentsCancel: true, pinnedHolds: true, boundForms: true, acceptUi: true };
const STRIPE = { provider: 'stripe', mode: 'test', merchantAccountId: 'acct_stripe_test', storeId: SITE };
const AUTHNET = { provider: 'authorize_net', mode: 'test', merchantAccountId: 'acct_authnet_test', storeId: SITE };
const contact = { email: 'shopper@example.test', delivery: syntheticDelivery, billing: syntheticDelivery };
const usd = minor => ({ currency: 'USD', minor });

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function signEvent(evidence) {
  const signature = createHmac('sha256', Buffer.from(KEY_HEX, 'hex'))
    .update(`${FINANCIAL_EVENT_PURPOSE}\n${canonicalJson(evidence)}`)
    .digest('hex');
  return { evidence, proof: { kid: 'v1', signature } };
}

function harness({ account = STRIPE, capabilities = CAPS_FULL, priceMinor = '2500' } = {}) {
  let calls = 0, writes = 0;
  const WRITE_OPS = new Set(['put', 'delete', 'deleteMany', 'compareAndSet', 'compareAndDelete', 'updateIf', 'set']);
  const counted = target => new Proxy(target, {
    get(kept, name) {
      if (typeof kept[name] !== 'function') return kept[name];
      return (...args) => {
        calls++;
        if (WRITE_OPS.has(String(name))) writes++;
        return kept[name](...args);
      };
    },
  });
  const raw = Object.fromEntries(Object.keys(manifest.storage).map(name => [name, ordersMemory()]));
  const saved = new Map();
  const put = (key, value) => saved.set(key, { value: structuredClone(value), revision: 's' + randomBytes(4).toString('hex') });
  put('host_proof_key', RING);
  put('checkoutHost', capabilities ? { ...account, capabilities } : { ...account });
  put('shippingRate', { configurationId: 'store-rate', revision: 1, mode: 'flat', amount: usd('500'), name: 'Standard' });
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
  raw.catalog_items.compareAndSet('hat', null, { recordKind: 'catalog-item', itemId: 'hat', name: 'Hat', sku: 'HAT', skuKey: 'HAT', fulfillment: 'physical', stockManagement: { mode: 'unmanaged' }, state: 'draft' });
  raw.catalog_prices.compareAndSet('hat', null, { recordKind: 'catalog-price', recordId: 'hat', catalogItemId: 'hat', regular: usd(priceMinor) });
  raw.catalog_manual_availability.compareAndSet('hat', null, { recordKind: 'catalog-manual-availability', recordId: 'hat', catalogItemId: 'hat', status: 'in-stock' });
  const ctx = {
    plugin: { id: COMMERCE_REGISTRY_RUNTIME_ID, version: '0.10.0' },
    site: { url: SITE, name: 'Synthetic store', locale: 'en' },
    log: { warn() {} },
    storage: Object.fromEntries(Object.entries(raw).map(([name, rows]) => [name, counted(rows)])),
    settings: counted(settings),
    cron: counted({ async list() { return [{ name: 'commerce-checkout-wakes', schedule: '* * * * *' }]; }, async schedule() {} }),
  };
  const call = async (route, input = {}, { key, user, method = 'POST' } = {}) => {
    calls = 0; writes = 0;
    const request = new Request(`${SITE}/_emdash/api/plugins/${COMMERCE_REGISTRY_RUNTIME_ID}/${route}`, {
      method,
      headers: { origin: SITE, 'sec-fetch-site': 'same-origin', ...(key ? { 'x-commerce-guest-capability': key } : {}) },
    });
    return plugin.routes[route].handler({ input, request, user }, ctx);
  };
  const shopper = async () => {
    const prep = await call('checkout/guest/prepare');
    const key = prep.capability.capability;
    const cart = await call(CART, { lines: [{ catalogItemId: 'hat', quantity: 1 }], version: null }, { key });
    assert.equal(cart.ok, true);
    return { key, cart };
  };
  const openSession = (createdAt = Math.floor(Date.now() / 1000), id = 'cs_1') => ({
    sessionId: id, redirectUrl: `https://pay.example.test/${id}`, createdAt, expiresAt: createdAt + 1830,
  });
  return {
    ctx, raw, settings, call, shopper, openSession,
    calls: () => calls,
    writes: () => writes,
    cartRow: () => [...raw.checkout_carts.rows.values()][0],
    attempts: () => [...raw.checkout_carts.rows.values()].flatMap(r => r.value.attempts),
  };
}

test('D16: host capability negotiation preserves legacy mode, activates supersede on full caps, and drains safely on rollback', async () => {
  const s = harness({ capabilities: null });
  const legacyResp = await s.call(HOST, { contract: 1, ...STRIPE });
  assert.deepEqual(legacyResp, { contract: 1, ready: true, kid: 'v1' });
  assert.equal('capabilities' in legacyResp, false);

  const { key, cart } = await s.shopper();
  const started = await s.call(DOOR, { contact, reviewToken: cart.reviewToken }, { key });
  assert.equal(started.ok, true);
  assert.ok(s.calls() <= 30, `start calls=${s.calls()}`);
  const { orderId, lockVersion } = started.lock;
  await s.call(SESSION, { orderId, lockVersion, outcome: 'open', session: s.openSession() });

  const readLegacy = await s.call(CART, { readOnly: true }, { key });
  assert.deepEqual(readLegacy.checkout.permittedActions, ['continue_payment']);
  const refusedLegacy = await s.call(CANCEL, {
    expectedAttemptId: started.checkout.attemptId,
    expectedCartVersion: readLegacy.cart.version,
    idempotencyKey: 'c_legacy_1',
  }, { key });
  assert.equal(refusedLegacy.ok, false);
  assert.equal(refusedLegacy.error.code, 'CHECKOUT_FROZEN');

  // Partial capabilities still keep supersede off
  const partial = await s.call(HOST, { contract: 1, ...STRIPE, capabilities: { ...CAPS_FULL, pinnedHolds: false } });
  assert.equal(partial.ready, true);
  assert.deepEqual((await s.call(CART, { readOnly: true }, { key })).checkout.permittedActions, ['continue_payment']);

  // Full capabilities turn supersede on
  const full = await s.call(HOST, { contract: 1, ...STRIPE, capabilities: CAPS_FULL });
  assert.deepEqual(full.capabilities, CAPS_FULL);
  const readFull = await s.call(CART, { readOnly: true }, { key });
  assert.deepEqual(readFull.checkout.permittedActions, ['continue_payment', 'cancel_checkout']);

  // Begin cancel, then roll back capabilities: new cancels fail closed while in-progress recovery drains via checkout/session
  const begun = await s.call(CANCEL, {
    expectedAttemptId: started.checkout.attemptId,
    expectedCartVersion: readFull.cart.version,
    idempotencyKey: 'c_full_1',
  }, { key });
  assert.equal(begun.ok, true);
  assert.equal(begun.cancel.generation, 1);

  await s.call(HOST, { contract: 1, ...STRIPE, capabilities: { paymentsCancel: false, pinnedHolds: false, boundForms: false, acceptUi: false } });
  const drained = await s.call(SESSION, {
    orderId, lockVersion, outcome: 'expired-unpaid', session: s.openSession(s.attempts()[0].session.createdAt), generation: 1,
  });
  assert.equal(drained.phase, 'released');
});

test('D11: 100 repeated readOnly cart GETs perform zero storage writes and zero provider mutations', async () => {
  const s = harness();
  const { key, cart } = await s.shopper();
  const started = await s.call(DOOR, {
    contact, reviewToken: cart.reviewToken,
    expectedAttemptId: null, expectedCartVersion: cart.cart.version, idempotencyKey: 'start_ro_1',
  }, { key });
  assert.equal(started.ok, true);
  await s.call(SESSION, { orderId: started.lock.orderId, lockVersion: started.lock.lockVersion, outcome: 'open', session: s.openSession() });

  const revBefore = s.cartRow().revision;
  for (let i = 0; i < 100; i++) {
    const res = await s.call(CART, { readOnly: true }, { key });
    assert.equal(res.ok, true);
    assert.equal(s.writes(), 0, `write occurred on readOnly iteration ${i}`);
    assert.ok(s.calls() <= 30, `readOnly calls=${s.calls()}`);
  }
  assert.equal(s.cartRow().revision, revBefore);
});

test('D2 & D3: price drop/rise projections, non-comparable add-on null liveEstimateTotal, and state priority', async () => {
  const s = harness();
  const { key, cart } = await s.shopper();
  const started = await s.call(DOOR, {
    contact, reviewToken: cart.reviewToken,
    expectedAttemptId: null, expectedCartVersion: cart.cart.version, idempotencyKey: 'start_p_1',
  }, { key });
  const opened = s.openSession();
  await s.call(SESSION, { orderId: started.lock.orderId, lockVersion: started.lock.lockVersion, outcome: 'open', session: opened });

  // Price drop: $25 -> $19 (with $5 flat shipping => frozen $30 vs live estimate $24)
  s.raw.catalog_prices.rows.get('hat').value.regular = usd('1900');
  const dropped = await s.call(CART, { readOnly: true }, { key });
  assert.deepEqual(dropped.checkout.frozenTotal, usd('3000'));
  assert.deepEqual(dropped.checkout.liveEstimateTotal, usd('2400'));
  assert.equal(dropped.checkout.lifecyclePhase, 'open');
  assert.equal(dropped.checkout.paymentExpiresAt, opened.expiresAt);
  assert.deepEqual(dropped.checkout.permittedActions, ['continue_payment', 'cancel_checkout']);

  // Price rise: $19 -> $40 (live estimate $45)
  s.raw.catalog_prices.rows.get('hat').value.regular = usd('4000');
  const raised = await s.call(CART, { readOnly: true }, { key });
  assert.deepEqual(raised.checkout.frozenTotal, usd('3000'));
  assert.deepEqual(raised.checkout.liveEstimateTotal, usd('4500'));

  // Add-on checkout suppresses liveEstimateTotal (null) so shopper is never misled
  const s2 = harness();
  const sh2 = await s2.shopper();
  const addons = [{ from: 'dinkus-coupons', ref: 'hold-c1', codes: ['SAVE5'], lines: [{ item: 'hat', price: '2500', qty: 1, off: '500' }] }];
  const st2 = await s2.call(DOOR, {
    contact, addons, reviewToken: sh2.cart.reviewToken,
    expectedAttemptId: null, expectedCartVersion: sh2.cart.cart.version, idempotencyKey: 'start_addon_1',
  }, { key: sh2.key });
  assert.equal(st2.ok, true);
  await s2.call(SESSION, { orderId: st2.lock.orderId, lockVersion: st2.lock.lockVersion, outcome: 'open', session: s2.openSession() });
  const r2 = await s2.call(CART, { readOnly: true }, { key: sh2.key });
  assert.deepEqual(r2.checkout.frozenTotal, usd('2500'));
  assert.equal(r2.checkout.liveEstimateTotal, null);
});

test('D4, D11 & D12: P3 explicit cancel-then-edit, bound forms, stale tabs, and strict D12 error precedence', async () => {
  const s = harness();
  const { key, cart } = await s.shopper();

  // Combined cancel+edit is refused on both cart and cancel routes
  const comboCart = await s.call(CART, { cancel: true, lines: [], version: cart.cart.version }, { key });
  assert.equal(comboCart.ok, false);
  assert.equal(comboCart.error.code, 'CHECKOUT_FROZEN');

  // Bound forms enforced when capabilities.boundForms === true
  const unbound = await s.call(DOOR, { contact, reviewToken: cart.reviewToken }, { key });
  assert.equal(unbound.ok, false);
  assert.equal(unbound.error.code, 'ATTEMPT_MISMATCH');
  assert.equal('lock' in unbound, false);

  const started = await s.call(DOOR, {
    contact, reviewToken: cart.reviewToken,
    expectedAttemptId: null, expectedCartVersion: cart.cart.version, idempotencyKey: 'start_b_1',
  }, { key });
  assert.equal(started.ok, true);
  const { attemptId } = started.checkout;
  const { orderId, lockVersion } = started.lock;
  const opened = s.openSession();
  await s.call(SESSION, { orderId, lockVersion, outcome: 'open', session: opened });

  // Empty {} lock recovery still works under boundForms
  const recoveredLock = await s.call(DOOR, {}, { key });
  assert.equal(recoveredLock.ok, true);
  assert.equal(recoveredLock.lock.orderId, orderId);

  const liveCart = await s.call(CART, { readOnly: true }, { key });
  const vActive = liveCart.cart.version;

  // Combined cancel+edit on cancel route fails closed
  const comboCancel = await s.call(CANCEL, {
    expectedAttemptId: attemptId, expectedCartVersion: vActive, idempotencyKey: 'c_combo', lines: [],
  }, { key });
  assert.equal(comboCancel.error.code, 'CHECKOUT_FROZEN');

  // Bound Continue: wrong displayedTotal or wrong cartVersion fails ATTEMPT_MISMATCH with zero redirectUrl/lock
  const badTotal = await s.call(DOOR, {
    expectedAttemptId: attemptId, expectedCartVersion: vActive, idempotencyKey: 'cont_1', displayedTotal: '2999',
  }, { key });
  assert.equal(badTotal.ok, false);
  assert.equal(badTotal.error.code, 'ATTEMPT_MISMATCH');
  assert.equal('lock' in badTotal, false);

  const okCont = await s.call(DOOR, {
    expectedAttemptId: attemptId, expectedCartVersion: vActive, idempotencyKey: 'cont_2', displayedTotal: '3000',
  }, { key });
  assert.equal(okCont.ok, true);
  assert.equal(okCont.checkout.redirectUrl, opened.redirectUrl);

  // Stale tab start (expectedAttemptId: null) with different idempotencyKey fails ATTEMPT_MISMATCH
  const staleTab = await s.call(DOOR, {
    contact, reviewToken: liveCart.reviewToken,
    expectedAttemptId: null, expectedCartVersion: vActive, idempotencyKey: 'start_other_tab',
  }, { key });
  assert.equal(staleTab.ok, false);
  assert.equal(staleTab.error.code, 'ATTEMPT_MISMATCH');
  assert.equal(staleTab.error.attemptId, attemptId);

  // Separate P3 flow: cancel -> release -> edit -> restart with fresh reviewToken
  const c1 = await s.call(CANCEL, { expectedAttemptId: attemptId, expectedCartVersion: vActive, idempotencyKey: 'c_p3_1' }, { key });
  assert.equal(c1.ok, true);
  assert.ok(s.calls() <= 30, `cancel calls=${s.calls()}`);
  // While cancelling, Continue and cart edit return CANCEL_IN_PROGRESS
  const contDuringCancel = await s.call(DOOR, {
    expectedAttemptId: attemptId, expectedCartVersion: c1.cancel.cartVersion, idempotencyKey: 'cont_c', displayedTotal: '3000',
  }, { key });
  assert.equal(contDuringCancel.error.code, 'CANCEL_IN_PROGRESS');
  const editDuringCancel = await s.call(CART, { lines: [{ catalogItemId: 'hat', quantity: 2 }], version: c1.cancel.cartVersion }, { key });
  assert.equal(editDuringCancel.error.code, 'CANCEL_IN_PROGRESS');

  await s.call(SESSION, { orderId, lockVersion, outcome: 'expired-unpaid', session: opened, generation: c1.cancel.generation });
  const afterRelease = await s.call(CART, { readOnly: true }, { key });
  assert.equal(afterRelease.checkout.lifecyclePhase, 'released');
  assert.deepEqual(afterRelease.checkout.permittedActions, ['edit_cart', 'start_checkout']);

  const edited = await s.call(CART, { lines: [{ catalogItemId: 'hat', quantity: 2 }], version: afterRelease.cart.version }, { key });
  assert.equal(edited.ok, true);
  assert.equal(edited.cart.lines[0].quantity, 2);

  // Restart using fresh version & reviewToken creates lockVersion 2
  const restarted = await s.call(DOOR, {
    contact, reviewToken: edited.reviewToken,
    expectedAttemptId: null, expectedCartVersion: edited.cart.version, idempotencyKey: 'start_p3_2',
  }, { key });
  assert.equal(restarted.ok, true);
  assert.equal(restarted.lock.lockVersion, 2);
  assert.deepEqual(restarted.checkout.frozenTotal, usd('5500'));

  // Strict D12 precedence: ALREADY_PAID beats ATTEMPT_MISMATCH
  const paidEv = signEvent({
    amountMinor: 5500, currency: 'USD', lockVersion: 2, merchantAccountId: STRIPE.merchantAccountId,
    mode: 'test', operationType: 'capture', orderId: restarted.lock.orderId, provider: 'stripe',
    providerOpId: 'ch_prec_1', storeId: SITE,
  });
  await s.call(FINANCIAL, paidEv);
  const staleAfterPaid = await s.call(CANCEL, {
    expectedAttemptId: 'wrong_attempt', expectedCartVersion: 'wrong_version', idempotencyKey: 'c_after_paid',
  }, { key });
  assert.equal(staleAfterPaid.error.code, 'ALREADY_PAID');
  const cartEditAfterPaid = await s.call(CART, { lines: [], version: 'wrong_version' }, { key });
  assert.equal(cartEditAfterPaid.error.code, 'ALREADY_PAID');
});

test('D9: preparing abort (abort-preparing) works directly on the returned sessionless lock; in_flight keeps attempt locked', async () => {
  const s = harness();
  const { key, cart } = await s.shopper();
  const started = await s.call(DOOR, {
    contact, reviewToken: cart.reviewToken,
    expectedAttemptId: null, expectedCartVersion: cart.cart.version, idempotencyKey: 'start_inf_1',
  }, { key });
  const { orderId, lockVersion } = started.lock;
  const { attemptId } = started.checkout;

  // abort-preparing works directly on the returned sessionless lock (phase paying, no session)
  assert.equal(s.attempts()[0].phase, 'paying');
  assert.equal(s.attempts()[0].session, undefined);
  const aborted = await s.call(SESSION, { orderId, lockVersion, outcome: 'abort-preparing' });
  assert.equal(aborted.phase, 'released');
  assert.equal(s.attempts()[0].banned, true);

  // Start second attempt and mark it in_flight; abort-preparing is refused once in_flight
  const r2 = await s.call(CART, { readOnly: true }, { key });
  const st2 = await s.call(DOOR, {
    contact, reviewToken: r2.reviewToken,
    expectedAttemptId: null, expectedCartVersion: r2.cart.version, idempotencyKey: 'start_inf_2',
  }, { key });
  // Attach an open hosted session first, then report in_flight and held -> both responses MUST suppress redirectUrl
  const hostedSess = s.openSession(Math.floor(Date.now() / 1000), 'cs_held_redirect');
  const openedHosted = await s.call(SESSION, { orderId: st2.lock.orderId, lockVersion: st2.lock.lockVersion, outcome: 'open', session: hostedSess });
  assert.equal(openedHosted.redirectUrl, hostedSess.redirectUrl);
  const inf = await s.call(SESSION, { orderId: st2.lock.orderId, lockVersion: st2.lock.lockVersion, outcome: 'in_flight' });
  assert.equal(inf.inFlight, true);
  assert.equal(inf.phase, 'paying');
  assert.equal(inf.redirectUrl, null, 'in_flight response must suppress redirectUrl even when a session exists');
  await assert.rejects(
    s.call(SESSION, { orderId: st2.lock.orderId, lockVersion: st2.lock.lockVersion, outcome: 'abort-preparing' }),
    err => err.code === 'SESSION_REFUSED' && err.status === 409,
  );

  const cartInf = await s.call(CART, { readOnly: true }, { key });
  assert.equal(cartInf.checkout.lifecyclePhase, 'in_flight');
  assert.deepEqual(cartInf.checkout.permittedActions, ['view_status']);
  assert.equal(cartInf.checkout.redirectUrl, null);

  // Cancel and edit are refused with PAYMENT_IN_FLIGHT and clear shopper-facing message
  const cancelInf = await s.call(CANCEL, {
    expectedAttemptId: st2.checkout.attemptId, expectedCartVersion: cartInf.cart.version, idempotencyKey: 'c_inf',
  }, { key });
  assert.equal(cancelInf.error.code, 'PAYMENT_IN_FLIGHT');
  assert.match(cancelInf.error.message, /in progress.*Wait/i);
  const editInf = await s.call(CART, { lines: [], version: cartInf.cart.version }, { key });
  assert.equal(editInf.error.code, 'PAYMENT_IN_FLIGHT');
  assert.notEqual(st2.checkout.attemptId, attemptId);

  // Transitioning in_flight -> held (FDSPendingReview) clears inFlight and suppresses redirectUrl on the session reply
  const holdUntil = Math.floor(Date.now() / 1000) + 900;
  const heldAfterInf = await s.call(SESSION, {
    orderId: st2.lock.orderId, lockVersion: st2.lock.lockVersion,
    outcome: 'held', reason: 'FDSPendingReview', earliestVerificationAt: holdUntil,
  });
  assert.equal(heldAfterInf.held, true);
  assert.equal(heldAfterInf.phase, 'paying');
  assert.equal(heldAfterInf.redirectUrl, null, 'held response must suppress redirectUrl even when a session exists');
  assert.equal(s.attempts()[1].inFlight, undefined);
  const cartHeld = await s.call(CART, { readOnly: true }, { key });
  assert.equal(cartHeld.checkout.lifecyclePhase, 'open');
  assert.equal(cartHeld.checkout.redirectUrl, null);
  assert.deepEqual(cartHeld.checkout.permittedActions, ['view_status']);
  assert.equal(cartHeld.checkout.earliestVerificationAt, holdUntil);
  const cancelHeld = await s.call(CANCEL, {
    expectedAttemptId: st2.checkout.attemptId, expectedCartVersion: cartHeld.cart.version, idempotencyKey: 'c_held_after_inf',
  }, { key });
  assert.equal(cancelHeld.error.code, 'PAYMENT_HELD');
  assert.equal(cancelHeld.error.earliestVerificationAt, holdUntil);
  assert.match(cancelHeld.error.message, /verified.*Wait/i);
});

test('D5, D14 & D17: 50-run Stripe pay-vs-supersede race produces at most one winner and never two orders', async () => {
  for (let i = 0; i < 50; i++) {
    const s = harness();
    const { key, cart } = await s.shopper();
    const started = await s.call(DOOR, {
      contact, reviewToken: cart.reviewToken,
      expectedAttemptId: null, expectedCartVersion: cart.cart.version, idempotencyKey: `race_s_${i}`,
    }, { key });
    const { orderId, lockVersion } = started.lock;
    const { attemptId } = started.checkout;
    const opened = s.openSession(Math.floor(Date.now() / 1000), `cs_race_${i}`);
    await s.call(SESSION, { orderId, lockVersion, outcome: 'open', session: opened });
    const ver = (await s.call(CART, { readOnly: true }, { key })).cart.version;
    const payEv = signEvent({
      amountMinor: 3000, currency: 'USD', lockVersion, merchantAccountId: STRIPE.merchantAccountId,
      mode: 'test', operationType: 'capture', orderId, provider: 'stripe',
      providerOpId: `ch_race_${i}`, storeId: SITE,
    });

    if (i % 2 === 0) {
      // Cancel begins, then capture lands before session expires -> capture wins, expire sees paid
      const c = await s.call(CANCEL, { expectedAttemptId: attemptId, expectedCartVersion: ver, idempotencyKey: `race_c_${i}` }, { key });
      assert.equal(c.ok, true);
      const fin = await s.call(FINANCIAL, payEv);
      assert.equal(fin.state, 'paid');
      const lateExp = await s.call(SESSION, { orderId, lockVersion, outcome: 'expired-unpaid', session: opened, generation: c.cancel.generation });
      assert.equal(lateExp.phase, 'paid');
    } else {
      // Capture lands first -> cancel refused ALREADY_PAID
      const fin = await s.call(FINANCIAL, payEv);
      assert.equal(fin.state, 'paid');
      const c = await s.call(CANCEL, { expectedAttemptId: attemptId, expectedCartVersion: ver, idempotencyKey: `race_c_${i}` }, { key });
      assert.equal(c.ok, false);
      assert.equal(c.error.code, 'ALREADY_PAID');
    }
    assert.equal(s.raw.orders.rows.size, 1, `run ${i}: expected exactly 1 order`);
    assert.equal(s.cartRow().value.paymentWinner.attemptId, attemptId);
  }
});

test('D6–D8: AcceptUI 0s cancel, FDSPendingReview held revert, and legacy Accept Hosted 20m drain without mutating state', async () => {
  // 1. AcceptUI.js cancels at 0s immediately and supports held revert
  const s = harness({ account: AUTHNET });
  const { key, cart } = await s.shopper();
  const started = await s.call(DOOR, {
    contact, reviewToken: cart.reviewToken, instrument: 'accept_ui',
    expectedAttemptId: null, expectedCartVersion: cart.cart.version, idempotencyKey: 'anet_ui_1',
  }, { key });
  assert.equal(started.ok, true);
  assert.equal(started.checkout.lifecyclePhase, 'open');
  assert.deepEqual(started.checkout.permittedActions, ['continue_payment', 'cancel_checkout']);
  assert.equal(started.checkout.earliestVerificationAt, null);

  const v1 = (await s.call(CART, { readOnly: true }, { key })).cart.version;
  const c1 = await s.call(CANCEL, { expectedAttemptId: started.checkout.attemptId, expectedCartVersion: v1, idempotencyKey: 'anet_c_1' }, { key });
  assert.equal(c1.ok, true);
  assert.equal(c1.cancel.phase, 'cancelling');

  // FDSPendingReview held reverts cancelling -> paying (open) and blocks subsequent cancel with PAYMENT_HELD
  const holdUntil = Math.floor(Date.now() / 1000) + 1200;
  const held = await s.call(SESSION, {
    orderId: started.lock.orderId, lockVersion: started.lock.lockVersion,
    outcome: 'held', reason: 'FDSPendingReview', earliestVerificationAt: holdUntil, generation: c1.cancel.generation,
  });
  assert.equal(held.held, true);
  assert.equal(held.phase, 'paying');
  assert.equal(held.earliestVerificationAt, holdUntil);

  const afterHold = await s.call(CART, { readOnly: true }, { key });
  assert.equal(afterHold.checkout.lifecyclePhase, 'open');
  assert.deepEqual(afterHold.checkout.permittedActions, ['view_status']);
  assert.equal(afterHold.checkout.redirectUrl, null);
  assert.equal(afterHold.checkout.earliestVerificationAt, holdUntil);

  // Bound Continue during explicit hold is refused with PAYMENT_HELD, matching permittedActions: ['view_status']
  const contHeld = await s.call(DOOR, {
    expectedAttemptId: started.checkout.attemptId, expectedCartVersion: afterHold.cart.version,
    idempotencyKey: 'anet_cont_held', displayedTotal: '3000',
  }, { key });
  assert.equal(contHeld.ok, false);
  assert.equal(contHeld.error.code, 'PAYMENT_HELD');
  assert.equal(contHeld.error.earliestVerificationAt, holdUntil);

  const blocked = await s.call(CANCEL, {
    expectedAttemptId: started.checkout.attemptId, expectedCartVersion: afterHold.cart.version, idempotencyKey: 'anet_c_2',
  }, { key });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'PAYMENT_HELD');
  assert.equal(blocked.error.earliestVerificationAt, holdUntil);

  // 2. Legacy Accept Hosted refuses cancel BEFORE max(expiresAt, createdAt+900)+300 WITHOUT mutating state
  const sLeg = harness({ account: AUTHNET });
  const shLeg = await sLeg.shopper();
  const stLeg = await sLeg.call(DOOR, {
    contact, reviewToken: shLeg.cart.reviewToken, instrument: 'accept_hosted',
    expectedAttemptId: null, expectedCartVersion: shLeg.cart.cart.version, idempotencyKey: 'anet_leg_1',
  }, { key: shLeg.key });
  const nowSec = Math.floor(Date.now() / 1000);
  const legSess = sLeg.openSession(nowSec, 'ah_1');
  await sLeg.call(SESSION, { orderId: stLeg.lock.orderId, lockVersion: stLeg.lock.lockVersion, outcome: 'open', session: legSess });

  const expectedEarliest = Math.max(legSess.expiresAt, legSess.createdAt + 900) + 300;
  const revBefore = sLeg.cartRow().revision;
  const readLeg = await sLeg.call(CART, { readOnly: true }, { key: shLeg.key });
  assert.deepEqual(readLeg.checkout.permittedActions, ['continue_payment']);
  assert.equal(readLeg.checkout.earliestVerificationAt, expectedEarliest);
  // Advertised continue_payment succeeds on the bound route for an open non-held legacy Accept Hosted session
  const contLeg = await sLeg.call(DOOR, {
    expectedAttemptId: stLeg.checkout.attemptId, expectedCartVersion: readLeg.cart.version,
    idempotencyKey: 'anet_leg_cont_1', displayedTotal: '3000',
  }, { key: shLeg.key });
  assert.equal(contLeg.ok, true);
  assert.equal(contLeg.checkout.redirectUrl, legSess.redirectUrl);

  const refusedEarly = await sLeg.call(CANCEL, {
    expectedAttemptId: stLeg.checkout.attemptId, expectedCartVersion: readLeg.cart.version, idempotencyKey: 'anet_leg_c1',
  }, { key: shLeg.key });
  assert.equal(refusedEarly.ok, false);
  assert.equal(refusedEarly.error.code, 'PAYMENT_HELD');
  assert.equal(refusedEarly.error.earliestVerificationAt, expectedEarliest);
  assert.equal(sLeg.cartRow().revision, revBefore, 'must refuse before mutating state');
  assert.equal(sLeg.attempts()[0].phase, 'paying');
  assert.equal(sLeg.attempts()[0].cancelReq, undefined);

  // Between expiresAt and earliestVerificationAt: neither continue nor cancel is permitted
  sLeg.attempts()[0].session = { ...legSess, createdAt: nowSec - 1900, expiresAt: nowSec - 60 };
  const readMid = await sLeg.call(CART, { readOnly: true }, { key: shLeg.key });
  assert.deepEqual(readMid.checkout.permittedActions, ['view_status']);
  assert.equal(readMid.checkout.redirectUrl, null);

  // After earliestVerificationAt elapses, projection exposes cancel_checkout and legacy Accept Hosted cancel succeeds cleanly
  sLeg.attempts()[0].session = { ...legSess, createdAt: nowSec - 3000, expiresAt: nowSec - 1200 };
  const readDrainable = await sLeg.call(CART, { readOnly: true }, { key: shLeg.key });
  assert.deepEqual(readDrainable.checkout.permittedActions, ['cancel_checkout']);
  assert.equal(readDrainable.checkout.redirectUrl, null);
  const cAfter = await sLeg.call(CANCEL, {
    expectedAttemptId: stLeg.checkout.attemptId, expectedCartVersion: sLeg.cartRow().revision, idempotencyKey: 'anet_leg_c2',
  }, { key: shLeg.key });
  assert.equal(cAfter.ok, true);
  assert.equal(cAfter.cancel.phase, 'cancelling');
});

test('D9 & D10: pinned holds checkpoint release (coupon before stock) and recovery generation fencing', async () => {
  const s = harness();
  const { key, cart } = await s.shopper();
  const started = await s.call(DOOR, {
    contact, reviewToken: cart.reviewToken, pinnedHolds: { couponRef: 'cpn_hold_1', stockRef: 'stk_hold_1' },
    expectedAttemptId: null, expectedCartVersion: cart.cart.version, idempotencyKey: 'pin_s_1',
  }, { key });
  const { orderId, lockVersion } = started.lock;
  const opened = s.openSession();
  await s.call(SESSION, { orderId, lockVersion, outcome: 'open', session: opened });

  const v1 = (await s.call(CART, { readOnly: true }, { key })).cart.version;
  const c1 = await s.call(CANCEL, { expectedAttemptId: started.checkout.attemptId, expectedCartVersion: v1, idempotencyKey: 'pin_c_1' }, { key });
  assert.equal(c1.cancel.generation, 1);

  // Provider confirms unpaid -> moves to releasing with pendingReleases ['coupon', 'stock']
  const exp = await s.call(SESSION, { orderId, lockVersion, outcome: 'expired-unpaid', session: opened, generation: 1 });
  assert.equal(exp.phase, 'releasing');
  assert.deepEqual(exp.pendingReleases, ['coupon', 'stock']);

  // Stock before coupon is refused
  await assert.rejects(
    s.call(SESSION, { orderId, lockVersion, outcome: 'release-checkpoint', checkpoint: 'stock', generation: 1 }),
    err => err.code === 'SESSION_REFUSED' && err.status === 409,
  );

  // Recovery bumps generation 1 -> 2, fencing stale generation 1
  const rec = await s.call(CANCEL, {
    expectedAttemptId: started.checkout.attemptId, expectedCartVersion: s.cartRow().revision, idempotencyKey: 'pin_rec_1', op: 'recover',
  }, { key });
  assert.equal(rec.ok, true);
  assert.equal(rec.cancel.generation, 2);
  assert.equal(rec.cancel.idempotencyKey, 'pin_c_1');
  assert.deepEqual(rec.cancel.pendingReleases, ['coupon', 'stock']);

  await assert.rejects(
    s.call(SESSION, { orderId, lockVersion, outcome: 'release-checkpoint', checkpoint: 'coupon', generation: 1 }),
    err => err.code === 'SESSION_REFUSED' && err.status === 409,
  );

  // Release coupon then stock with generation 2 -> transitions to released
  const cp1 = await s.call(SESSION, { orderId, lockVersion, outcome: 'release-checkpoint', checkpoint: 'coupon', generation: 2 });
  assert.equal(cp1.phase, 'releasing');
  assert.deepEqual(cp1.pendingReleases, ['stock']);
  assert.ok(s.calls() <= 30, `checkpoint calls=${s.calls()}`);

  const cp2 = await s.call(SESSION, { orderId, lockVersion, outcome: 'release-checkpoint', checkpoint: 'stock', generation: 2 });
  assert.equal(cp2.phase, 'released');
  assert.equal((await s.call(CART, { readOnly: true }, { key })).checkout.lifecyclePhase, 'released');
});

test('D13: non-sliding 60m coupon lineage across 10 cycles and COUPON_WINDOW_TOO_SHORT refusal under 2160s', async () => {
  const s = harness();
  const { key } = await s.shopper();
  const nowSec = Math.floor(Date.now() / 1000);
  const fixedDeadline = nowSec + 3600;
  const addons = [{ from: 'dinkus-coupons', ref: 'hold-lin', codes: ['SPRING20'], lines: [{ item: 'hat', price: '2500', qty: 1, off: '200' }] }];

  for (let i = 0; i < 10; i++) {
    const cur = await s.call(CART, { readOnly: true }, { key });
    // Even if host tries to extend deadline to fixedDeadline + i*600, Commerce pins min(prior, incoming)
    const st = await s.call(DOOR, {
      contact, addons, reviewToken: cur.reviewToken, couponDeadlineAt: fixedDeadline + i * 600,
      expectedAttemptId: null, expectedCartVersion: cur.cart.version, idempotencyKey: `lin_s_${i}`,
    }, { key });
    assert.equal(st.ok, true, `cycle ${i} failed: ${JSON.stringify(st)}`);
    assert.equal(s.cartRow().value.couponLineage.SPRING20.deadlineAt, fixedDeadline);
    await s.call(SESSION, { orderId: st.lock.orderId, lockVersion: st.lock.lockVersion, outcome: 'not-created' });
  }

  // Remaining window < 2160s (1860 + 300) refuses with COUPON_WINDOW_TOO_SHORT
  s.cartRow().value.couponLineage.SPRING20.deadlineAt = nowSec + 2000;
  const curShort = await s.call(CART, { readOnly: true }, { key });
  const refused = await s.call(DOOR, {
    contact, addons, reviewToken: curShort.reviewToken, couponDeadlineAt: nowSec + 3600,
    expectedAttemptId: null, expectedCartVersion: curShort.cart.version, idempotencyKey: 'lin_short',
  }, { key });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'COUPON_WINDOW_TOO_SHORT');

  // Once prior deadline has passed, a fresh competitive claim epoch starts cleanly
  s.cartRow().value.couponLineage.SPRING20.deadlineAt = nowSec - 10;
  const curFresh = await s.call(CART, { readOnly: true }, { key });
  const freshStart = await s.call(DOOR, {
    contact, addons, reviewToken: curFresh.reviewToken, couponDeadlineAt: nowSec + 3600,
    expectedAttemptId: null, expectedCartVersion: curFresh.cart.version, idempotencyKey: 'lin_fresh',
  }, { key });
  assert.equal(freshStart.ok, true);
  assert.equal(s.cartRow().value.couponLineage.SPRING20.deadlineAt, nowSec + 3600);
});

test('D14: out-of-order & replayed signed captures, immutable paymentWinner, PaidTwiceNotice, and 10h cart.left delay', async () => {
  const s = harness();
  const { key, cart } = await s.shopper();
  // Attempt 1 starts and releases unpaid
  const st1 = await s.call(DOOR, {
    contact, reviewToken: cart.reviewToken,
    expectedAttemptId: null, expectedCartVersion: cart.cart.version, idempotencyKey: 'd14_s1',
  }, { key });
  const opened1 = s.openSession(Math.floor(Date.now() / 1000), 'cs_d14_1');
  await s.call(SESSION, { orderId: st1.lock.orderId, lockVersion: st1.lock.lockVersion, outcome: 'open', session: opened1 });
  await s.call(SESSION, { orderId: st1.lock.orderId, lockVersion: st1.lock.lockVersion, outcome: 'expired-unpaid', session: opened1 });

  // Verify cart.left does NOT fire before endedAt + 36000s, and DOES fire at endedAt + 36000s
  const endedAt = s.attempts()[0].endedAt;
  assert.equal(typeof endedAt, 'number');
  s.cartRow().value.remindAt = String(endedAt + 100);
  await remindCarts(s.ctx, endedAt + 35_000);
  assert.equal(s.cartRow().value.leftKey, undefined, 'must not emit cart.left before 10h after unpaid end');
  assert.equal(s.cartRow().value.remindAt, String(endedAt + 36_000));

  // Attempt 2 starts and wins payment
  const cur2 = await s.call(CART, { readOnly: true }, { key });
  const st2 = await s.call(DOOR, {
    contact, reviewToken: cur2.reviewToken,
    expectedAttemptId: null, expectedCartVersion: cur2.cart.version, idempotencyKey: 'd14_s2',
  }, { key });
  const cap2 = signEvent({
    amountMinor: 3000, currency: 'USD', lockVersion: st2.lock.lockVersion, merchantAccountId: STRIPE.merchantAccountId,
    mode: 'test', operationType: 'capture', orderId: st2.lock.orderId, provider: 'stripe', providerOpId: 'ch_win_2', storeId: SITE,
  });
  const res2 = await s.call(FINANCIAL, cap2);
  assert.equal(res2.result, 'applied');
  assert.ok(s.calls() <= 30, `financial calls=${s.calls()}`);
  // Replay is duplicate
  assert.equal((await s.call(FINANCIAL, cap2)).result, 'duplicate');

  // Out-of-order late capture on released attempt 1 records SECOND_PAYMENT + paidTwiceNotices, never changes winner or makes 2nd order
  const cap1 = signEvent({
    amountMinor: 3000, currency: 'USD', lockVersion: st1.lock.lockVersion, merchantAccountId: STRIPE.merchantAccountId,
    mode: 'test', operationType: 'capture', orderId: st1.lock.orderId, provider: 'stripe', providerOpId: 'ch_late_1', storeId: SITE,
  });
  const res1 = await s.call(FINANCIAL, cap1);
  assert.equal(res1.result, 'review');
  assert.ok(res1.review.includes('SECOND_PAYMENT'));
  assert.equal(s.cartRow().value.paymentWinner.attemptId, st2.checkout.attemptId);
  assert.equal(s.raw.orders.rows.size, 1);
  assert.equal(s.attempts()[0].finance.paidTwiceNotices.length, 1);
  assert.equal(s.attempts()[0].finance.paidTwiceNotices[0].winnerAttemptId, st2.checkout.attemptId);
  assert.equal(s.attempts()[0].finance.paidTwiceNotices[0].providerOpId, 'ch_late_1');

  // Paid cart never emits cart.left even past 10h
  await remindCarts(s.ctx, endedAt + 40_000);
  assert.equal(s.cartRow().value.leftKey, undefined);

  // Separate unpaid cart DOES emit cart.left once now >= endedAt + 36000
  const sUnpaid = harness();
  const shU = await sUnpaid.shopper();
  const stU = await sUnpaid.call(DOOR, {
    contact, reviewToken: shU.cart.reviewToken,
    expectedAttemptId: null, expectedCartVersion: shU.cart.cart.version, idempotencyKey: 'd14_unpaid',
  }, { key: shU.key });
  await sUnpaid.call(SESSION, { orderId: stU.lock.orderId, lockVersion: stU.lock.lockVersion, outcome: 'not-created' });
  const endU = sUnpaid.attempts()[0].endedAt;
  await remindCarts(sUnpaid.ctx, endU + 36_001);
  assert.ok(sUnpaid.cartRow().value.leftKey, 'unpaid cart should emit cart.left at 10h after endedAt');

  // Financial-event release (full refund arriving before capture) sets endedAt and shifts remindAt to endedAt + 36000s
  const sFinRel = harness();
  const shF = await sFinRel.shopper();
  const stF = await sFinRel.call(DOOR, {
    contact, reviewToken: shF.cart.reviewToken,
    expectedAttemptId: null, expectedCartVersion: shF.cart.cart.version, idempotencyKey: 'd14_fin_rel',
  }, { key: shF.key });
  // Simulate checkout started 1h earlier (remindAt was start + 36000)
  const startRemind = Math.floor(Date.now() / 1000) + 32_400;
  sFinRel.cartRow().value.remindAt = String(startRemind);
  await sFinRel.call(FINANCIAL, signEvent({
    amountMinor: 3000, currency: 'USD', lockVersion: stF.lock.lockVersion, merchantAccountId: STRIPE.merchantAccountId,
    mode: 'test', operationType: 'full_refund', orderId: stF.lock.orderId, provider: 'stripe', providerOpId: 're_before_cap', storeId: SITE,
  }));
  await sFinRel.call(FINANCIAL, signEvent({
    amountMinor: 3000, currency: 'USD', lockVersion: stF.lock.lockVersion, merchantAccountId: STRIPE.merchantAccountId,
    mode: 'test', operationType: 'capture', orderId: stF.lock.orderId, provider: 'stripe', providerOpId: 'ch_after_ref', storeId: SITE,
  }));
  const relAttempt = sFinRel.attempts()[0];
  assert.equal(relAttempt.phase, 'released');
  assert.equal(relAttempt.paymentReleaseReason, 'refunded');
  assert.equal(typeof relAttempt.endedAt, 'number');
  assert.equal(sFinRel.cartRow().value.remindAt, String(relAttempt.endedAt + 36_000));
  // Does not emit cart.left before endedAt + 36000s
  await remindCarts(sFinRel.ctx, relAttempt.endedAt + 35_000);
  assert.equal(sFinRel.cartRow().value.leftKey, undefined);
});

test('D11 & D12: concurrent bound starts enforce idempotency inside CAS loop and cart write quotes never bleed across concurrent replacements', async () => {
  // 1. Concurrent bound starts with expectedAttemptId: null and different idempotencyKeys
  const s = harness();
  const { key, cart } = await s.shopper();
  const [a, b] = await Promise.all([
    s.call(DOOR, {
      contact, reviewToken: cart.reviewToken,
      expectedAttemptId: null, expectedCartVersion: cart.cart.version, idempotencyKey: 'race_k1',
    }, { key }),
    s.call(DOOR, {
      contact, reviewToken: cart.reviewToken,
      expectedAttemptId: null, expectedCartVersion: cart.cart.version, idempotencyKey: 'race_k2',
    }, { key }),
  ]);
  const winner = a.ok ? a : b;
  const loser = a.ok ? b : a;
  assert.equal(winner.ok, true);
  assert.equal(loser.ok, false);
  assert.equal(loser.error.code, 'ATTEMPT_MISMATCH');
  assert.equal(loser.error.attemptId, winner.checkout.attemptId);
  assert.match(loser.error.message, /Reload/i);
  assert.equal(s.attempts().length, 1);

  // 2. Cart write-quote snapshot consistency: concurrent replacement between CAS and reread re-quotes the returned cart
  const s2 = harness();
  const prep = await s2.call('checkout/guest/prepare', {});
  const key2 = prep.capability.capability;
  // Seed a second item priced at $40.00
  await s2.raw.catalog_items.compareAndSet('mug', null, {
    recordKind: 'catalog-item', itemId: 'mug', name: 'Mug', sku: 'MUG', skuKey: 'MUG',
    fulfillment: 'physical', stockManagement: { mode: 'unmanaged' }, state: 'draft',
  });
  await s2.raw.catalog_prices.compareAndSet('mug', null, {
    recordKind: 'catalog-price', recordId: 'mug', catalogItemId: 'mug', regular: usd('4000'),
  });
  await s2.raw.catalog_manual_availability.compareAndSet('mug', null, {
    recordKind: 'catalog-manual-availability', recordId: 'mug', catalogItemId: 'mug', status: 'in-stock',
  });
  // Intercept compareAndSet on checkout_carts so immediately after writing hat ($25), another tab replaces cart with mug ($40)
  const origCas = s2.raw.checkout_carts.compareAndSet.bind(s2.raw.checkout_carts);
  let injected = false;
  s2.raw.checkout_carts.compareAndSet = async (id, rev, value) => {
    const res = await origCas(id, rev, value);
    if (res.applied && !injected) {
      injected = true;
      await origCas(id, res.revision, { ...value, cart: { lines: [{ catalogItemId: 'mug', quantity: 1 }] } });
    }
    return res;
  };
  const written = await s2.call(CART, { lines: [{ catalogItemId: 'hat', quantity: 1 }], version: null }, { key: key2 });
  assert.equal(written.ok, true);
  assert.deepEqual(written.cart.lines, [{ catalogItemId: 'mug', quantity: 1 }]);
  assert.equal(written.checkout.liveEstimateTotal.minor, '4500', 'liveEstimateTotal must reflect the reread mug ($40 + $5 ship), not the stale hat quote');
  // The returned reviewToken must also match the reread cart so starting checkout succeeds
  const stMug = await s2.call(DOOR, {
    contact, reviewToken: written.reviewToken,
    expectedAttemptId: null, expectedCartVersion: written.cart.version, idempotencyKey: 'mug_start_1',
  }, { key: key2 });
  assert.equal(stMug.ok, true, `reviewToken mismatch: ${JSON.stringify(stMug)}`);
  assert.equal(stMug.checkout.frozenTotal.minor, '4500');
});

test('library compatibility: GuestCheckoutError keeps ErrorOptions third and release-checkpoint confirms managed Inventory release', async () => {
  // 1. Exported GuestCheckoutError constructor forwards its 3rd argument as ErrorOptions (cause)
  const cause = new Error('root failure');
  const err = new GuestCheckoutError('UNAVAILABLE', 'Checkout failed', { cause });
  assert.equal(err.code, 'UNAVAILABLE');
  assert.equal(err.message, 'Checkout failed');
  assert.equal(err.cause, cause);
  assert.equal(err.detail, undefined);

  // 2. Managed-stock attempt with pinnedHolds.couponRef waits for Inventory release before marking released
  const carts = ordersMemory();
  const assocs = ordersMemory();
  const nowSec = Math.floor(Date.now() / 1000);
  const stock = {
    operationId: 'att-managed-1',
    binding: { providerRef: 'inv-1', poolId: 'pool-1', defaultFulfillmentLocationId: 'loc-1' },
    requirements: [{ skuId: 'sku-hat', quantity: 1, allowBackorders: false }],
  };
  await carts.compareAndSet('cart-managed-1', null, {
    cart: { lines: [{ catalogItemId: 'hat', quantity: 1 }] },
    cartExpires: String(nowSec + 86_400),
    attempts: [{
      attemptId: 'att-managed-1',
      cart: [{ catalogItemId: 'hat', quantity: 1 }],
      payment: {
        attemptId: 'att-managed-1',
        bindingRef: 'stripe:test:acct_1:store_1',
        lines: [{ catalogItemId: 'hat', name: 'Hat', quantity: 1, unitPrice: usd('2500') }],
        total: usd('2500'),
        paymentWindow: { minSeconds: 1800, maxSeconds: 1860 },
        paymentMethods: ['card'],
      },
      stock,
      pinnedHolds: { couponRef: 'cpn_managed_1' },
      phase: 'releasing',
      paymentReleaseReason: 'cancelled-unpaid',
      op: { key: 'c_managed_1', generation: 1, leaseAt: nowSec },
    }],
  });
  await assocs.compareAndSet('att-managed-1', null, {
    recordKind: 'checkout-payment-association',
    attemptId: 'att-managed-1',
    cartId: 'cart-managed-1',
    bindingRef: 'stripe:test:acct_1:store_1',
  });

  let releaseCalls = 0;
  let releaseAnswer = 'unknown';
  const runtime = {
    carts,
    paymentAssociations: createCheckoutPaymentAssociationPort(assocs),
    capabilities: ordersMemory(),
    catalog: {},
    host: {
      resolveInventory: async () => ({
        reserve: async () => 'reserved',
        release: async () => { releaseCalls += 1; return releaseAnswer; },
      }),
    },
  };

  // First checkpoint releases coupon, attempts Inventory release (returns 'unknown') -> MUST stay 'releasing'
  const r1 = await attachCheckoutSession(runtime, {
    orderId: 'order:att-managed-1', lockVersion: 1, outcome: 'release-checkpoint', checkpoint: 'coupon', generation: 1,
  });
  assert.equal(releaseCalls, 1);
  assert.equal(r1.phase, 'releasing');
  assert.deepEqual(r1.pendingReleases, []);

  // Once Inventory confirms 'released', repeating the idempotent checkpoint finishes transition to 'released'
  releaseAnswer = 'released';
  const r2 = await attachCheckoutSession(runtime, {
    orderId: 'order:att-managed-1', lockVersion: 1, outcome: 'release-checkpoint', checkpoint: 'coupon', generation: 1,
  });
  assert.equal(releaseCalls, 2);
  assert.equal(r2.phase, 'released');
});
