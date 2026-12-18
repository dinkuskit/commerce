// Cross-version upgrade proof for active-checkout reviewToken replay validation:
//   npm run build && COMMERCE_UPGRADE_FROM_SANDBOX=<older checkout>/dist/sandbox node --test tests/upgrade/review-token-replay-upgrade.test.mjs
// The older release's compiled runtime writes an active unpaid checkout attempt (with no stored reviewToken field),
// a paid receipt, and checkout settings to on-disk SQLite; this PR's compiled runtime then reopens that exact database
// and proves stale-token rejection (409 REVIEWED_CART_MISMATCH), refreshed-token replay, and preserved settings/receipts.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import BetterSqlite3 from 'better-sqlite3';
import {
  COMMERCE_REGISTRY_RUNTIME_ID,
  GuestCheckoutError,
  computeReviewedCartToken,
} from '../../dist/features/checkout/index.js';
import { runtimeFixture, SITE } from '../features/checkout/registry-runtime.mjs';

const from = process.env.COMMERCE_UPGRADE_FROM_SANDBOX;
const owner = COMMERCE_REGISTRY_RUNTIME_ID;
const contact = {
  email: 'shopper@example.test',
  billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' },
};
const oneHat = [{ catalogItemId: 'hat', quantity: 1 }];
const twoHats = [{ catalogItemId: 'hat', quantity: 2 }];
const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });

const call = (state, route, input, capability) => state.plugin.invokeRoute(route, input, {
  url: `${SITE}/_emdash/api/plugins/${owner}/${route}`,
  method: 'POST',
  headers: {
    origin: SITE,
    'sec-fetch-site': 'same-origin',
    ...(capability ? { 'x-commerce-guest-capability': capability } : {}),
  },
});

function storedRows(databasePath, collection) {
  const sqlite = new BetterSqlite3(databasePath);
  try {
    return sqlite
      .prepare('SELECT id, data FROM _plugin_storage WHERE plugin_id = ? AND collection = ?')
      .all(owner, collection)
      .map(row => ({ id: row.id, record: JSON.parse(row.data) }));
  } finally {
    sqlite.close();
  }
}

test('active unpaid checkout written before reviewToken persistence rejects stale token, replays refreshed token, and preserves settings and receipts after upgrade', { skip: !from && 'set COMMERCE_UPGRADE_FROM_SANDBOX' }, async (t) => {
  const directory = await mkdtemp('/tmp/commerce-upgrade-review-token-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'store.db');

  const oldManifest = JSON.parse(await readFile(join(from, 'manifest.json'), 'utf8'));
  const oldBackend = await readFile(join(from, 'plugin.mjs'), 'utf8');
  const hasCartRoute = Array.isArray(oldManifest.routes) && oldManifest.routes.some(route => route.name === 'checkout/guest/cart');

  // Phase 1: pre-upgrade compiled bundle writes settings, an active unpaid checkout (2x hat = $5.00), and a paid receipt (1x hat = $2.50).
  const release = await runtimeFixture({ databasePath, artifactManifest: oldManifest, backendSource: oldBackend });
  let activeCap, paidCap, staleToken, preSettings, paidOrderId, paidReceiptId;
  try {
    const prepActive = await call(release, 'checkout/guest/prepare', {});
    assert.equal(prepActive.ok, true, JSON.stringify(prepActive));
    activeCap = prepActive.capability.capability;
    if (hasCartRoute) {
      const tab1 = await call(release, 'checkout/guest/cart', { lines: oneHat, version: null }, activeCap);
      assert.equal(tab1.ok, true, JSON.stringify(tab1));
      staleToken = await computeReviewedCartToken(tab1.cart.version, tab1.cart.lines, ['250']);
      const tab2 = await call(release, 'checkout/guest/cart', { lines: twoHats, version: tab1.cart.version }, activeCap);
      assert.equal(tab2.ok, true, JSON.stringify(tab2));
      const tab2Token = await computeReviewedCartToken(tab2.cart.version, tab2.cart.lines, ['250']);
      const started = await call(release, 'checkout/guest/start', { contact, reviewToken: tab2Token }, activeCap);
      assert.equal(started.ok, true, JSON.stringify(started));
      assert.equal(started.checkout.total.minor, '500');
    } else {
      staleToken = await computeReviewedCartToken(null, oneHat, ['250']);
      const started = await call(release, 'checkout/guest/start', { contact, lines: twoHats }, activeCap);
      assert.equal(started.ok, true, JSON.stringify(started));
      assert.equal(started.checkout.total.minor, '500');
    }

    // Create and settle a separate paid order before upgrade to prove paid receipts remain intact.
    const prepPaid = await call(release, 'checkout/guest/prepare', {});
    assert.equal(prepPaid.ok, true, JSON.stringify(prepPaid));
    paidCap = prepPaid.capability.capability;
    if (hasCartRoute) {
      const savedPaid = await call(release, 'checkout/guest/cart', { lines: oneHat, version: null }, paidCap);
      assert.equal(savedPaid.ok, true, JSON.stringify(savedPaid));
    }
    const startedPaid = await call(
      release,
      'checkout/guest/start',
      hasCartRoute ? { contact } : { contact, lines: oneHat },
      paidCap,
    );
    assert.equal(startedPaid.ok, true, JSON.stringify(startedPaid));
    const paidRowPre = storedRows(databasePath, 'checkout_carts').find(
      row => row.record.attempts[0]?.attemptId === startedPaid.checkout.attemptId,
    );
    assert.ok(paidRowPre);
    const paidAttemptPre = paidRowPre.record.attempts[0];
    release.setTransportOverride(async (path, init) => {
      if (path.endsWith('-binding') || path.startsWith('/v1/checkout/wakes')) return undefined;
      const request = JSON.parse(new TextDecoder().decode(init.body));
      return json({
        outcome: 'paid',
        attemptId: request.attemptId,
        total: paidAttemptPre.payment.total,
        session: paidAttemptPre.session,
        paymentId: 'pi_pre_upgrade',
      });
    });
    const settled = await call(release, hasCartRoute ? 'checkout/guest/cart' : 'checkout/guest/status', {}, paidCap);
    assert.equal(settled.ok, true, JSON.stringify(settled));
    assert.equal(settled.checkout.state, 'paid', JSON.stringify(settled.checkout));
    paidOrderId = settled.checkout.order.orderId;
    paidReceiptId = settled.checkout.order.receiptId;
    preSettings = await release.settings.get('installedCheckout');
  } finally {
    await release.close();
  }

  const preCarts = storedRows(databasePath, 'checkout_carts');
  assert.equal(preCarts.length, 2);
  const preActiveRow = preCarts.find(row => row.record.attempts[0]?.phase === 'paying');
  const prePaidRow = preCarts.find(row => row.record.attempts[0]?.phase === 'paid');
  assert.ok(preActiveRow, 'expected pre-upgrade active unpaid attempt');
  assert.ok(prePaidRow, 'expected pre-upgrade paid attempt');
  const preActiveAttempt = preActiveRow.record.attempts[0];
  assert.equal(Object.hasOwn(preActiveAttempt, 'reviewToken'), false, 'pre-upgrade attempt must lack reviewToken');
  assert.ok(preActiveAttempt.session?.redirectUrl);
  assert.equal(preActiveAttempt.payment.total.minor, '500');

  // Phase 2: reopen the exact same SQLite database under this PR's compiled bundle.
  const upgraded = await runtimeFixture({ databasePath, seed: false, config: null });
  t.after(() => upgraded.close());
  assert.equal(await upgraded.settings.get('installedCheckout'), preSettings, 'installedCheckout setting preserved');

  let paymentCalls = 0;
  let activeOutcome = 'open';
  upgraded.setTransportOverride(async (path, init) => {
    if (path.endsWith('-binding') || path.startsWith('/v1/checkout/wakes')) return undefined;
    paymentCalls += 1;
    const request = JSON.parse(new TextDecoder().decode(init.body));
    return json({
      outcome: activeOutcome,
      attemptId: request.attemptId,
      total: preActiveAttempt.payment.total,
      session: preActiveAttempt.session,
      ...(activeOutcome === 'paid' ? { paymentId: 'pi_post_upgrade' } : {}),
    });
  });

  // 1. Existing paid receipt stays intact and replays cleanly even with a stale token.
  const paidRead = await call(upgraded, 'checkout/guest/cart', {}, paidCap);
  assert.equal(paidRead.ok, true, JSON.stringify(paidRead));
  assert.equal(paidRead.checkout.state, 'paid');
  assert.equal(paidRead.checkout.redirectUrl, null);
  assert.equal(paidRead.checkout.order.orderId, paidOrderId);
  assert.equal(paidRead.checkout.order.receiptId, paidReceiptId);
  const paidReplay = await call(upgraded, 'checkout/guest/start', { contact, reviewToken: staleToken }, paidCap);
  assert.equal(paidReplay.ok, true, JSON.stringify(paidReplay));
  assert.equal(paidReplay.checkout.state, 'paid');
  assert.equal(paidReplay.checkout.redirectUrl, null);
  assert.equal(paidReplay.checkout.order.orderId, paidOrderId);
  assert.equal(paymentCalls, 0);

  // 2. Stale $2.50 reviewToken against pre-upgrade $5.00 active attempt rejects with 409 REVIEWED_CART_MISMATCH.
  const rejected = await call(upgraded, 'checkout/guest/start', { contact, reviewToken: staleToken }, activeCap);
  assert.equal(rejected.ok, false, JSON.stringify(rejected));
  assert.equal(rejected.error.code, 'REVIEWED_CART_MISMATCH');
  assert.equal(new GuestCheckoutError(rejected.error.code).status, 409);
  assert.equal('checkout' in rejected, false);
  assert.equal(paymentCalls, 0, 'stale rejection must not contact Payments');
  const intactActive = storedRows(databasePath, 'checkout_carts').find(row => row.id === preActiveRow.id).record.attempts[0];
  assert.equal(intactActive.attemptId, preActiveAttempt.attemptId);
  assert.equal(intactActive.phase, 'paying');
  assert.equal(intactActive.session?.redirectUrl, preActiveAttempt.session.redirectUrl);

  // 3. Reloading the cart and minting a matching reviewToken replays the active redirect cleanly.
  const reloaded = await call(upgraded, 'checkout/guest/cart', {}, activeCap);
  assert.equal(reloaded.ok, true, JSON.stringify(reloaded));
  assert.equal(reloaded.checkout.attemptId, preActiveAttempt.attemptId);
  const refreshedToken = await computeReviewedCartToken(
    reloaded.cart.version,
    reloaded.checkout.lines,
    reloaded.checkout.lines.map(line => line.unitPrice.minor),
  );
  const replayed = await call(upgraded, 'checkout/guest/start', { contact, reviewToken: refreshedToken }, activeCap);
  assert.equal(replayed.ok, true, JSON.stringify(replayed));
  assert.equal(replayed.checkout.state, 'pending');
  assert.equal(replayed.checkout.attemptId, preActiveAttempt.attemptId);
  assert.equal(replayed.checkout.redirectUrl, preActiveAttempt.session.redirectUrl);
  assert.equal(replayed.checkout.total.minor, '500');

  // 4. Omitted reviewToken replay keeps working, and settling to paid preserves both orders.
  const omitted = await call(upgraded, 'checkout/guest/start', { contact }, activeCap);
  assert.equal(omitted.ok, true, JSON.stringify(omitted));
  assert.equal(omitted.checkout.attemptId, preActiveAttempt.attemptId);
  assert.equal(omitted.checkout.redirectUrl, preActiveAttempt.session.redirectUrl);

  activeOutcome = 'paid';
  const settledPost = await call(upgraded, 'checkout/guest/cart', {}, activeCap);
  assert.equal(settledPost.ok, true, JSON.stringify(settledPost));
  assert.equal(settledPost.checkout.state, 'paid');
  assert.equal(settledPost.checkout.order.total.minor, '500');

  const orders = storedRows(databasePath, 'orders');
  assert.equal(orders.length, 2);
  assert.ok(orders.some(row => row.record.paidOrder.orderId === paidOrderId));
  assert.ok(orders.some(row => row.record.paidOrder.orderId === settledPost.checkout.order.orderId));

  t.diagnostic(JSON.stringify({
    fromVersion: oldManifest.version,
    fromHasCartRoute: hasCartRoute,
    preUpgradeActiveHasReviewToken: Object.hasOwn(preActiveAttempt, 'reviewToken'),
    settingsPreserved: (await upgraded.settings.get('installedCheckout')) === preSettings,
    staleRejection: { code: rejected.error.code, status: new GuestCheckoutError(rejected.error.code).status, paymentCallsBeforeRefusal: 0 },
    refreshedReplay: { ok: replayed.ok, sameAttempt: replayed.checkout.attemptId === preActiveAttempt.attemptId, sameRedirect: replayed.checkout.redirectUrl === preActiveAttempt.session.redirectUrl, totalMinor: replayed.checkout.total.minor },
    omittedReplay: { ok: omitted.ok, sameAttempt: omitted.checkout.attemptId === preActiveAttempt.attemptId },
    paidReceiptPreserved: { state: paidRead.checkout.state, replayState: paidReplay.checkout.state, ordersCountAfterSettle: orders.length },
  }));
});
