// End-to-end D17 integration proofs for A2 order fulfillment gating in the compiled Registry bundle (workerd + SQLite).
import assert from 'node:assert/strict';
import test from 'node:test';
import { PluginStorageRepository } from 'emdash';
import { saveMerchantStoreSettings } from '../../dist/features/store-settings/index.js';
import { syntheticDelivery } from '../features/checkout/fixture.mjs';
import { ADDONS_DOOR, MONEY_DOOR, SITE, runtimeFixture } from '../features/checkout/registry-runtime.mjs';

const TOTAL = 250;
const contact = {
  email: 'shopper@example.test',
  delivery: syntheticDelivery,
  billing: { name: 'Bill Payer', line1: '9 Billing Way', city: 'Billtown', postalCode: '00009', country: 'US' },
};

async function setupPhysicalStore(t) {
  const state = await runtimeFixture();
  t.after(() => state.close());
  const hat = await state.collections.catalog_items.get('hat');
  await state.collections.catalog_items.put('hat', { ...hat, fulfillment: 'physical', weightOz: 4.5 });
  await saveMerchantStoreSettings(state.settings, { expectedRevision: null, storeCountry: 'US', shippingCountries: ['US', 'CA'] });

  const createPaidOrder = async () => {
    const key = (await state.call('checkout/guest/prepare')).capability.capability;
    assert.equal((await state.call('checkout/guest/cart', { lines: [{ catalogItemId: 'hat', quantity: 1 }], version: null }, key)).ok, true);
    const { lock } = await state.call(ADDONS_DOOR, { contact }, key);
    assert.ok(lock);
    assert.equal((await state.invoke(ADDONS_DOOR, {}, key)).checkout.state, 'pending');
    const captured = await state.pay(lock, 'capture', 'pi_' + lock.orderId);
    assert.deepEqual([captured.result, captured.state], ['applied', 'paid']);
    return lock;
  };

  const admin = input => state.plugin.invokeRoute('admin', input, {
    url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/admin`,
    method: 'POST', user: { id: 'owner', role: 50 }, ui: { surface: 'admin-page' },
  });
  const agent = input => state.plugin.invokeRoute('orders', input, {
    url: `${SITE}/_emdash/api/plugins/${state.manifest.id}/orders`,
    method: 'POST', user: { id: 'agent', role: 50 },
  });
  const fulfill = input => state.door('fulfillment', input);
  const outbox = topic => state.door('courier/outbox', { courier: 1, op: 'since', topic, after: null, limit: 50 });

  return { state, createPaidOrder, admin, agent, fulfill, outbox };
}

test('D17: racing finance and completion in both CAS commit orderings never corrupts state or emits false Courier events', async t => {
  const { state, createPaidOrder, agent, fulfill, outbox } = await setupPhysicalStore(t);

  // Ordering A: complete reads v1, refund commits v2 before complete writes -> complete retries and returns "stopped".
  const lockA = await createPaidOrder();
  const realCas = PluginStorageRepository.prototype.compareAndSet;
  let injectedRefund = false;
  const mockA = t.mock.method(PluginStorageRepository.prototype, 'compareAndSet', async function (id, rev, value) {
    if (!injectedRefund && this.collection === 'orders' && id === lockA.orderId && value.completed) {
      injectedRefund = true;
      mockA.mock.restore();
      const refund = await state.pay(lockA, 'full_refund', 're_race_a');
      assert.equal(refund.state, 'refunded');
    }
    return realCas.call(this, id, rev, value);
  });
  const raceA = await agent({ action: 'complete', orderId: lockA.orderId, version: 1, carrier: 'UPS', tracking: '1Z_RACE_A' });
  assert.equal(injectedRefund, true);
  assert.equal(raceA.result, 'stopped');
  assert.equal(raceA.order.status, 'processing');
  assert.equal(raceA.order.version, 2);
  assert.equal(raceA.order.completed, null);
  assert.equal(raceA.order.finance.state, 'refunded');

  // Ordering B: refund reads v1, complete commits v2 before refund writes -> refund retries against completed record and keeps completed without bumping revision or re-queuing Ship.
  const lockB = await createPaidOrder();
  await fulfill({ op: 'settle', taken: [{ orderId: lockB.orderId, version: 1 }] });
  let injectedComplete = false;
  const mockB = t.mock.method(PluginStorageRepository.prototype, 'compareAndSet', async function (id, rev, value) {
    if (!injectedComplete && this.collection === 'orders' && id === lockB.orderId && value.finance?.state === 'refunded') {
      injectedComplete = true;
      mockB.mock.restore();
      const comp = await agent({ action: 'complete', orderId: lockB.orderId, version: 1, carrier: 'USPS', tracking: '9400_RACE_B' });
      assert.equal(comp.result, 'saved');
      await fulfill({ op: 'settle', taken: [{ orderId: lockB.orderId, version: 2 }] });
    }
    return realCas.call(this, id, rev, value);
  });
  const raceB = await state.pay(lockB, 'full_refund', 're_race_b');
  assert.equal(injectedComplete, true);
  assert.equal(raceB.state, 'refunded');
  const recB = await state.collections.orders.get(lockB.orderId);
  assert.equal(recB.revision, 2);
  assert.equal(recB.shipKey, '');
  assert.equal(recB.completed.tracking, '9400_RACE_B');
  assert.equal(recB.finance.state, 'refunded');

  // Backdate keys >60s so Courier settles them, then verify lockA has zero shipped/tracking events while lockB has shipped and both have refunded.
  for (const id of [lockA.orderId, lockB.orderId]) {
    const rec = await state.collections.orders.get(id);
    await state.collections.orders.put(id, {
      ...rec,
      ...(rec.shippedKey && { shippedKey: `2026-10-01T00:00:00.000Z ${id}` }),
      ...(rec.refundedKey && { refundedKey: `2026-10-01T00:00:00.000Z ${id}` }),
    });
  }
  const shipped = await outbox('order.shipped');
  assert.deepEqual(shipped.items.map(i => i.data.orderId), [lockB.orderId]);
  assert.deepEqual((await outbox('order.tracking_updated')).items, []);
  assert.deepEqual((await outbox('order.refunded')).items.map(i => i.data.orderId).sort(), [lockA.orderId, lockB.orderId].sort());
});

test('D17: admin stale submit, direct form URL, delivery edit, and reopen gate', async t => {
  const { state, createPaidOrder, admin, outbox } = await setupPhysicalStore(t);
  const lock = await createPaidOrder();

  // Open finish form at v1 before dispute arrives.
  const openForm = await admin({ type: 'block_action', action_id: 'orders.finish:' + encodeURIComponent(lock.orderId) });
  const submitId = openForm.blocks.find(b => b.type === 'form').submit.action_id;
  assert.equal(submitId, 'orders.complete:1:' + encodeURIComponent(lock.orderId));

  // Dispute opens -> bumps revision to 2.
  assert.equal((await state.pay(lock, 'dispute_opened', 'dp_1')).state, 'disputed');

  // Direct form open is blocked and renders payment cue without Complete order button.
  const direct = await admin({ type: 'block_action', action_id: 'orders.finish:' + encodeURIComponent(lock.orderId) });
  assert.equal(direct.blocks.some(b => b.type === 'form'), false);
  const directText = JSON.stringify(direct);
  assert.match(directText, /Payment disputed/);
  assert.doesNotMatch(directText, /Complete order|orders\.finish:/);

  // Stale submit takes existing non-saved path and re-renders payment cue with no success banner.
  const stale = await admin({ type: 'form_submit', action_id: submitId, values: { carrier: 'UPS', tracking: '1Z' } });
  const staleText = JSON.stringify(stale);
  assert.match(staleText, /Order not completed/);
  assert.match(staleText, /This order changed since you opened it/);
  assert.match(staleText, /Payment disputed/);
  assert.doesNotMatch(staleText, /Order completed|Complete order|orders\.finish:/);

  // Delivery correction on stopped order succeeds without restoring shipKey or emitting Courier events.
  const addrForm = await admin({ type: 'block_action', action_id: 'orders.address:' + encodeURIComponent(lock.orderId) });
  const addrSubmit = addrForm.blocks.find(b => b.type === 'form').submit.action_id;
  const savedAddr = await admin({
    type: 'form_submit',
    action_id: addrSubmit,
    values: { ...syntheticDelivery, line1: '2 Corrected Way', line2: '' },
  });
  assert.match(JSON.stringify(savedAddr), /Address saved/);
  const afterAddr = await state.collections.orders.get(lock.orderId);
  assert.equal(afterAddr.revision, 3);
  assert.equal(afterAddr.shipKey, '');
  assert.equal(afterAddr.shippedKey, undefined);

  // Normal reopen works on a partially refunded completed order, whereas post-completion stopped order suppresses and refuses reopen.
  const lockDone = await createPaidOrder();
  const comp = await admin({
    type: 'form_submit',
    action_id: 'orders.complete:1:' + encodeURIComponent(lockDone.orderId),
    values: { carrier: 'USPS', tracking: '9400_DONE' },
  });
  assert.match(JSON.stringify(comp), /Order completed/);
  assert.equal((await state.pay(lockDone, 'partial_refund', 're_part', 50)).state, 'partially_refunded');
  const partialView = await admin({ type: 'block_action', action_id: 'orders.open:' + encodeURIComponent(lockDone.orderId) });
  assert.match(JSON.stringify(partialView), /Move back to Processing/);

  assert.equal((await state.pay(lockDone, 'full_refund', 're_rest', TOTAL - 50)).state, 'refunded');
  const stoppedView = await admin({ type: 'block_action', action_id: 'orders.open:' + encodeURIComponent(lockDone.orderId) });
  assert.doesNotMatch(JSON.stringify(stoppedView), /Move back to Processing|orders\.reopen:/);
  const refusedReopen = await admin({ type: 'block_action', action_id: 'orders.reopen:2:' + encodeURIComponent(lockDone.orderId) });
  assert.match(JSON.stringify(refusedReopen), /Order not changed/);
  assert.doesNotMatch(JSON.stringify(refusedReopen), /Moved back to Processing/);

  // Normal reopen succeeds on a paid/partially_refunded order.
  const lockReopen = await createPaidOrder();
  await admin({
    type: 'form_submit',
    action_id: 'orders.complete:1:' + encodeURIComponent(lockReopen.orderId),
    values: { carrier: 'UPS', tracking: '1Z_OK' },
  });
  await state.pay(lockReopen, 'partial_refund', 're_ok', 50);
  const allowedReopen = await admin({ type: 'block_action', action_id: 'orders.reopen:2:' + encodeURIComponent(lockReopen.orderId) });
  assert.match(JSON.stringify(allowedReopen), /Moved back to Processing/);

  // Zero false Courier events from refused complete on `lock`.
  assert.deepEqual((await outbox('order.shipped')).items, []);
  assert.deepEqual((await outbox('order.tracking_updated')).items, []);
});

test('D17: agent show/list expose revision, completion, and finance across all states; complete/reopen honor stopped', async t => {
  const { state, createPaidOrder, agent } = await setupPhysicalStore(t);
  const [lPaid, lPart, lRef, lVoid, lDisp, lDone] = [
    await createPaidOrder(),
    await createPaidOrder(),
    await createPaidOrder(),
    await createPaidOrder(),
    await createPaidOrder(),
    await createPaidOrder(),
  ];
  await state.pay(lPart, 'partial_refund', 're_p', 50);
  await state.pay(lRef, 'full_refund', 're_r');
  await state.pay(lVoid, 'void', 'vo_v');
  await state.pay(lDisp, 'dispute_opened', 'dp_d');
  assert.equal((await agent({ action: 'complete', orderId: lDone.orderId, version: 1, carrier: 'UPS', tracking: '1Z_D' })).result, 'saved');
  await state.pay(lDone, 'full_refund', 're_done');

  const expected = new Map([
    [lPaid.orderId, ['processing', 1, 'paid', false]],
    [lPart.orderId, ['processing', 1, 'partially_refunded', false]],
    [lRef.orderId, ['processing', 2, 'refunded', false]],
    [lVoid.orderId, ['processing', 2, 'voided', false]],
    [lDisp.orderId, ['processing', 2, 'disputed', false]],
    [lDone.orderId, ['completed', 2, 'refunded', true]],
  ]);
  for (const [orderId, tuple] of expected) {
    const shown = (await agent({ action: 'show', orderId })).order;
    assert.deepEqual([shown.status, shown.version, shown.finance.state, Boolean(shown.completed)], tuple, orderId);
  }
  const listed = (await agent({ action: 'list' })).orders;
  for (const item of listed) {
    assert.deepEqual([item.status, item.version, item.finance.state, Boolean(item.completed)], expected.get(item.orderId), item.orderId);
  }

  // Agent complete on stopped returns { result: "stopped", order }, and delivery edit on stopped works.
  const stoppedComplete = await agent({ action: 'complete', orderId: lDisp.orderId, version: 1, carrier: 'x'.repeat(65) });
  assert.equal(stoppedComplete.result, 'stopped');
  assert.equal(stoppedComplete.order.status, 'processing');
  assert.equal(stoppedComplete.order.version, 2);

  const addrEdit = await agent({
    action: 'address',
    orderId: lDisp.orderId,
    version: 2,
    address: { ...syntheticDelivery, line1: '77 Stopped St' },
  });
  assert.equal(addrEdit.result, 'saved');
  assert.equal(addrEdit.order.version, 3);
  assert.equal(addrEdit.order.shipTo.line1, '77 Stopped St');
  assert.equal((await state.collections.orders.get(lDisp.orderId)).shipKey, '');

  // Reopen on completed refunded returns { result: "stopped", order }.
  const stoppedReopen = await agent({ action: 'reopen', orderId: lDone.orderId, version: 2 });
  assert.equal(stoppedReopen.result, 'stopped');
  assert.equal(stoppedReopen.order.status, 'completed');
});

test('D17: Ship settlement during stop, terminal ack, invalid/transient retry, and post-recovery settle', async t => {
  const { state, createPaidOrder, fulfill, outbox } = await setupPhysicalStore(t);
  const lock = await createPaidOrder();
  const label = (version, extra = {}) => ({
    eventId: `lbl-${lock.orderId}-v${version}`,
    orderId: lock.orderId,
    version,
    carrier: 'USPS',
    tracking: '9400 SYNTHETIC',
    ...extra,
  });

  // Pending offers v1 initially.
  assert.deepEqual((await fulfill({ op: 'pending' })).orders.map(o => [o.orderId, o.version]), [[lock.orderId, 1]]);

  // Dispute opens -> leaves pending, bumps revision to 2.
  await state.pay(lock, 'dispute_opened', 'dp_1');
  assert.deepEqual((await fulfill({ op: 'pending' })).orders, []);

  // Pre-stop (v1) and mid-stop (v2) labels are terminally acked without completing.
  assert.deepEqual(
    (await fulfill({ op: 'settle', labels: [label(1), label(2)] })).done,
    [`lbl-${lock.orderId}-v1`, `lbl-${lock.orderId}-v2`],
  );
  assert.equal((await state.collections.orders.get(lock.orderId)).completed, undefined);

  // Dispute won -> recovers to paid, bumps revision to 3, restores shipKey.
  await state.pay(lock, 'dispute_won', 'dp_1');
  assert.deepEqual((await fulfill({ op: 'pending' })).orders.map(o => [o.orderId, o.version]), [[lock.orderId, 3]]);

  // Old v1/v2 labels ack cleanly without completing; invalid carrier at v3 is NOT acked (retries); transient CAS error also retries.
  assert.deepEqual(
    (await fulfill({ op: 'settle', labels: [label(1), label(2), label(3, { carrier: 'x'.repeat(65) })] })).done,
    [`lbl-${lock.orderId}-v1`, `lbl-${lock.orderId}-v2`],
  );
  assert.equal((await state.collections.orders.get(lock.orderId)).completed, undefined);

  const realCas = PluginStorageRepository.prototype.compareAndSet;
  let failedOnce = false;
  const transient = t.mock.method(PluginStorageRepository.prototype, 'compareAndSet', function (...args) {
    if (!failedOnce && this.collection === 'orders') {
      failedOnce = true;
      return { applied: false };
    }
    return realCas.apply(this, args);
  });
  assert.deepEqual((await fulfill({ op: 'settle', labels: [label(3)] })).done, []);
  transient.mock.restore();
  assert.equal(failedOnce, true);
  assert.equal((await state.collections.orders.get(lock.orderId)).completed, undefined);

  // Retry succeeds and settles v3 -> revision 4.
  assert.deepEqual((await fulfill({ op: 'settle', labels: [label(3)] })).done, [`lbl-${lock.orderId}-v3`]);
  const completed = await state.collections.orders.get(lock.orderId);
  assert.equal(completed.revision, 4);
  assert.equal(completed.completed.tracking, '9400 SYNTHETIC');

  // Only one shipped event after settling time, zero tracking_updated.
  await state.collections.orders.put(lock.orderId, { ...completed, shippedKey: `2026-10-01T00:00:00.000Z ${lock.orderId}` });
  assert.deepEqual((await outbox('order.shipped')).items.map(i => i.data.orderId), [lock.orderId]);
  assert.deepEqual((await outbox('order.tracking_updated')).items, []);
});
