import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateBlocks } from '@emdash-cms/blocks/server';
import { createDialect } from 'emdash/db/sqlite';
import { adaptSandboxEntry } from 'emdash/internal/plugins/adapt-sandbox-entry';
import {
  MAX_TRACKING_UPDATES,
  ORDERS_COLLECTION,
  backfillNotified,
  checkOrder,
  completeForm,
  completeOrder,
  courierOutbox,
  createPaidOrderReceiver,
  fulfillment,
  isMaterialTrackingChange,
  listOrders,
  normalizeCarrier,
  normalizeTracking,
  normalizeTrackingPair,
  ordersApi,
  ordersBlocks,
  reopenOrder,
} from '../../../dist/features/orders/index.js';
import { ordersMemory } from '../../helpers/orders-memory.mjs';

registerHooks({
  resolve: (specifier, context, next) => specifier.startsWith('virtual:emdash/') ? { url: 'data:text/javascript,export const devServer = false; export default undefined;', shortCircuit: true } : next(specifier, context),
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.includes('/node_modules/emdash/dist/') || !loaded.source) return loaded;
    return { ...loaded, source: String(loaded.source).replaceAll('import.meta.env', '({ DEV: false, PROD: true })') };
  },
});

const { EmDashRuntime } = await import('emdash/internal/plugin-test-runtime');
const { PluginStorageRepository } = await import('emdash');
import descriptor from '../../../dist/sandbox/index.mjs';
import definition from '../../../dist/sandbox/plugin.mjs';

const ID = 'dinkus-commerce';
const EDITOR = { id: 'editor', email: 'editor@shop.test', name: 'Editor', role: 40, createdAt: new Date() };
const usd = minor => ({ currency: 'USD', minor });
const delivery = name => ({ name, line1: '1 Example Way', city: 'Testville', postalCode: '00000', country: 'US' });
const paidOrder = (id, email = 'shopper@example.test', name = 'Shopper', lines = [['mug', 'Mug']]) => ({
  schema: 'dinkuskit.commerce.paid-order/v1',
  orderId: id,
  receiptId: 'r-' + id,
  attemptId: 'a-' + id,
  paidAt: '2026-11-20T10:00:00Z',
  lines: lines.map(([catalogItemId, lineName]) => ({ catalogItemId, quantity: 1, name: lineName, unitPrice: usd('900') })),
  total: usd(String(900 * lines.length)),
  mode: 'test',
  paymentId: 'pi_' + id,
  contactSnapshot: {
    schema: 'dinkuskit.commerce.checkout-contact/v1',
    requirePhoneNumber: false,
    revision: null,
    contact: { email, delivery: delivery(name) },
  },
});

const T0 = Date.parse('2026-12-01T12:00:00.000Z');
const iso = offsetMs => new Date(T0 + offsetMs).toISOString();

async function seedMemory(id = 'o1') {
  const orders = ordersMemory();
  const numbers = ordersMemory();
  await createPaidOrderReceiver(orders, numbers).receive(paidOrder(id));
  return {
    orders,
    numbers,
    ctx: { storage: { orders, order_numbers: numbers } },
    api: (input, role = 50) => ordersApi({ user: { id: 'agent', role }, input }, { storage: { orders, order_numbers: numbers } }),
    admin: input => ordersBlocks({ user: { role: 50 }, ui: { surface: 'admin-page' }, input }, { storage: { orders, order_numbers: numbers } }),
  };
}

function meteredCollection(target) {
  let calls = 0;
  const proxy = new Proxy(target, {
    get(obj, prop) {
      const value = obj[prop];
      if (typeof value !== 'function') return value;
      return (...args) => {
        calls++;
        return value.apply(obj, args);
      };
    },
  });
  return { proxy, reset: () => { calls = 0; }, count: () => calls };
}

test('shared normalization and material-change vectors match Store emails contract', () => {
  assert.equal(normalizeCarrier(null), '');
  assert.equal(normalizeCarrier(undefined), '');
  assert.equal(normalizeCarrier('   '), '');
  assert.equal(normalizeCarrier('  ＵＳＰＳ  '), 'usps');
  assert.equal(normalizeCarrier('  FedEx\u00A0\u00A0 Ground  '), 'fedex ground');
  assert.equal(normalizeCarrier('UPS   Express'), 'ups express');

  assert.equal(normalizeTracking(null), '');
  assert.equal(normalizeTracking(undefined), '');
  assert.equal(normalizeTracking('  \u00A0 '), '');
  assert.equal(normalizeTracking(' ９４００ 1000\u00A00001 '), '940010000001');
  assert.equal(normalizeTracking('1z 999 aa1 01'), '1Z999AA101');

  const prev = normalizeTrackingPair('USPS', '9400 1000 0001');
  // Equivalent after NFKC, whitespace collapse/removal, and case folding -> not material.
  assert.equal(isMaterialTrackingChange('  ｕｓｐｓ ', '940010000001', prev, true), false);
  // Unconfirmed previous notification forces material even when pair matches.
  assert.equal(isMaterialTrackingChange('USPS', '9400 1000 0001', prev, false), true);
  // Removal (empty/blank tracking) is never material, even when unconfirmed.
  assert.equal(isMaterialTrackingChange('UPS', '', prev, true), false);
  assert.equal(isMaterialTrackingChange('UPS', '   ', prev, false), false);
  // Empty-to-non-empty and carrier-only changes with non-empty tracking are material.
  assert.equal(isMaterialTrackingChange('FedEx', '7777 8888', { carrier: '', tracking: '' }, true), true);
  assert.equal(isMaterialTrackingChange('UPS', '9400 1000 0001', prev, true), true);
  // Tracking change with same carrier is material.
  assert.equal(isMaterialTrackingChange('USPS', '9400 1000 0002', prev, true), true);
});

test('first completion, re-completion, opt-out, removal, and lifetime mint cap of 5', async () => {
  const { orders } = await seedMemory('o1');
  // First completion: notifyCustomer: false is ignored; no trackKey minted; notified initialized.
  assert.equal(await completeOrder(orders, 'o1', 1, { carrier: 'USPS', tracking: 'TRACK-0', notifyCustomer: false }, iso(0)), 'saved');
  let row = await orders.get('o1');
  assert.equal(row.trackKey, undefined);
  assert.equal(row.trackSeq, 0);
  assert.deepEqual(row.notified, { carrier: 'usps', tracking: 'TRACK-0' });
  assert.equal(row.notifiedConfirmed, true);

  // Reopen after 60s settles initial completion; identical normalized tracking is silent.
  assert.equal(await reopenOrder(orders, 'o1', 2, T0 + 70_000), 'saved');
  assert.equal(await completeOrder(orders, 'o1', 3, { carrier: '  usps ', tracking: ' track-0 ' }, iso(75_000)), 'saved');
  row = await orders.get('o1');
  assert.equal(row.trackKey, undefined);
  assert.equal(row.trackSeq, 0);

  // Removal leaves notified unchanged and mints nothing.
  assert.equal(await reopenOrder(orders, 'o1', 4, T0 + 150_000), 'saved');
  assert.equal(await completeOrder(orders, 'o1', 5, { carrier: 'UPS', tracking: '   ' }, iso(155_000)), 'saved');
  row = await orders.get('o1');
  assert.equal(row.trackKey, undefined);
  assert.deepEqual(row.notified, { carrier: 'usps', tracking: 'TRACK-0' });

  // Opt-out leaves notified and notifiedConfirmed unchanged and mints nothing.
  assert.equal(await reopenOrder(orders, 'o1', 6, T0 + 220_000), 'saved');
  assert.equal(await completeOrder(orders, 'o1', 7, { carrier: 'UPS', tracking: 'TRACK-OPT-OUT', notifyCustomer: false }, iso(225_000)), 'saved');
  row = await orders.get('o1');
  assert.equal(row.trackKey, undefined);
  assert.equal(row.trackSeq, 0);
  assert.deepEqual(row.notified, { carrier: 'usps', tracking: 'TRACK-0' });
  assert.equal(row.notifiedConfirmed, true);

  // Reopening an opt-out re-completion within 60s does NOT wipe settled notified state!
  assert.equal(await reopenOrder(orders, 'o1', 8, T0 + 230_000), 'saved');
  row = await orders.get('o1');
  assert.deepEqual(row.notified, { carrier: 'usps', tracking: 'TRACK-0' });

  // Mint 5 distinct updates (cap = 5), then verify 6th completes silently without minting.
  let rev = 9;
  for (let seq = 1; seq <= MAX_TRACKING_UPDATES; seq++) {
    const at = iso(300_000 + seq * 70_000);
    assert.equal(await completeOrder(orders, 'o1', rev++, { carrier: 'USPS', tracking: `TRACK-${seq}` }, at), 'saved');
    row = await orders.get('o1');
    assert.equal(row.trackSeq, seq);
    assert.equal(row.trackKey, `${at} o1`);
    assert.equal(row.notifiedConfirmed, true);
    assert.deepEqual(row.notified, { carrier: 'usps', tracking: `TRACK-${seq}` });
    assert.equal(await reopenOrder(orders, 'o1', rev++, T0 + 300_000 + seq * 70_000 + 65_000), 'saved');
    assert.equal((await orders.get('o1')).trackSeq, seq, 'trackSeq never decreases on reopen');
  }
  assert.equal(await completeOrder(orders, 'o1', rev++, { carrier: 'UPS', tracking: 'TRACK-6' }, iso(900_000)), 'saved');
  row = await orders.get('o1');
  assert.equal(row.trackSeq, 5);
  assert.equal(row.trackKey, undefined, '6th update does not mint');
  assert.equal(row.completed.tracking, 'TRACK-6');
});

test('unsettled first-completion reopen (t=10s -> empty -> A) and T+61s reopen rollback before courier pull', async () => {
  // Unsettled first completion reopened at t=10s resets notified so subsequent completion stays first completion.
  const a = await seedMemory('o-unsettled');
  assert.equal(await completeOrder(a.orders, 'o-unsettled', 1, { carrier: 'USPS', tracking: 'TRACK-A' }, iso(0)), 'saved');
  assert.equal(await reopenOrder(a.orders, 'o-unsettled', 2, T0 + 10_000), 'saved');
  let row = await a.orders.get('o-unsettled');
  assert.equal(row.notified, undefined);
  assert.equal(row.notifiedConfirmed, undefined);
  // Complete empty, reopen within 60s, then complete with A -> still first completion, zero tracking_updated minted.
  assert.equal(await completeOrder(a.orders, 'o-unsettled', 3, {}, iso(15_000)), 'saved');
  assert.equal(await reopenOrder(a.orders, 'o-unsettled', 4, T0 + 25_000), 'saved');
  assert.equal(await completeOrder(a.orders, 'o-unsettled', 5, { carrier: 'USPS', tracking: 'TRACK-A' }, iso(30_000)), 'saved');
  row = await a.orders.get('o-unsettled');
  assert.equal(row.trackKey, undefined);
  assert.equal(row.trackSeq, 0);
  assert.deepEqual(row.notified, { carrier: 'usps', tracking: 'TRACK-A' });

  // Reopen at T+61s while trackKey is set (before Courier pull) clears trackKey and sets notifiedConfirmed=false.
  const b = await seedMemory('o-rollback');
  assert.equal(await completeOrder(b.orders, 'o-rollback', 1, { carrier: 'USPS', tracking: 'TRACK-A' }, iso(0)), 'saved');
  assert.equal(await reopenOrder(b.orders, 'o-rollback', 2, T0 + 70_000), 'saved');
  assert.equal(await completeOrder(b.orders, 'o-rollback', 3, { carrier: 'USPS', tracking: 'TRACK-B' }, iso(80_000)), 'saved');
  assert.equal((await b.orders.get('o-rollback')).trackSeq, 1);
  assert.ok((await b.orders.get('o-rollback')).trackKey);
  // Reopen 61 seconds after TRACK-B completion (before courier pulled TRACK-B).
  assert.equal(await reopenOrder(b.orders, 'o-rollback', 4, T0 + 80_000 + 61_000), 'saved');
  row = await b.orders.get('o-rollback');
  assert.equal(row.trackKey, undefined);
  assert.equal(row.notifiedConfirmed, false);
  assert.equal(row.trackSeq, 1);
  // Next completion with the SAME tracking B mints seq=2 because notifiedConfirmed is false.
  assert.equal(await completeOrder(b.orders, 'o-rollback', 5, { carrier: 'USPS', tracking: 'TRACK-B' }, iso(150_000)), 'saved');
  row = await b.orders.get('o-rollback');
  assert.equal(row.trackSeq, 2);
  assert.equal(row.trackKey, `${iso(150_000)} o-rollback`);
  assert.equal(row.notifiedConfirmed, true);
});

test('pre-upgrade completed order backfills lazily on reopen and finance write with zero retroactive minting', async () => {
  const { orders, numbers } = await seedMemory('o-legacy');
  // Seed pre-upgrade completed row (no notified, no trackSeq, no trackKey, no settledOnce).
  const raw = await orders.get('o-legacy');
  orders.rows.set('o-legacy', {
    revision: 'legacy-rev',
    value: {
      ...raw,
      revision: 2,
      shippedKey: '2026-11-25T10:00:00.000Z o-legacy',
      completed: { at: '2026-11-25T10:00:00.000Z', carrier: 'USPS', tracking: '9400 LEGACY' },
    },
  });
  // Readable by checkOrder and listOrders without modification.
  assert.equal((await listOrders(orders))[0].completed.tracking, '9400 LEGACY');
  // Backfill on finance write (without minting).
  const receiver = createPaidOrderReceiver(orders, numbers);
  await receiver.finance('o-legacy', { seq: 1, state: 'partially_refunded', captured: 900, refunded: 100, lost: 0, review: [] });
  let row = await orders.get('o-legacy');
  assert.deepEqual(row.notified, { carrier: 'usps', tracking: '9400LEGACY' });
  assert.equal(row.trackSeq, 0);
  assert.equal(row.trackKey, undefined);

  // Separate pre-upgrade order reopened directly -> lazy backfill inside reopenOrder.
  const other = await seedMemory('o-legacy-2');
  const raw2 = await other.orders.get('o-legacy-2');
  other.orders.rows.set('o-legacy-2', {
    revision: 'legacy-rev-2',
    value: {
      ...raw2,
      revision: 2,
      shippedKey: '2026-11-25T10:00:00.000Z o-legacy-2',
      completed: { at: '2026-11-25T10:00:00.000Z', carrier: 'USPS', tracking: '9400 LEGACY' },
    },
  });
  assert.equal(await reopenOrder(other.orders, 'o-legacy-2', 2, T0), 'saved');
  row = await other.orders.get('o-legacy-2');
  assert.deepEqual(row.notified, { carrier: 'usps', tracking: '9400LEGACY' });
  assert.equal(row.notifiedConfirmed, true);
  assert.equal(row.trackSeq, 0);
  // Re-completing with same normalized tracking stays silent.
  assert.equal(await completeOrder(other.orders, 'o-legacy-2', 3, { carrier: 'usps', tracking: '9400legacy' }, iso(1000)), 'saved');
  assert.equal((await other.orders.get('o-legacy-2')).trackKey, undefined);
  // Reopening and re-completing with new tracking mints seq=1.
  assert.equal(await reopenOrder(other.orders, 'o-legacy-2', 4, T0 + 70_000), 'saved');
  assert.equal(await completeOrder(other.orders, 'o-legacy-2', 5, { carrier: 'UPS', tracking: '1ZNEW' }, iso(75_000)), 'saved');
  assert.equal((await other.orders.get('o-legacy-2')).trackSeq, 1);
  assert.equal((await other.orders.get('o-legacy-2')).trackKey, `${iso(75_000)} o-legacy-2`);

  // Direct backfill helper is idempotent.
  const b = backfillNotified({ paidOrder: paidOrder('o-b'), completed: { at: iso(0), carrier: 'DHL', tracking: 'A B' } });
  assert.deepEqual(b.notified, { carrier: 'dhl', tracking: 'AB' });
  assert.equal(backfillNotified(b), b);
});

test('manual completeForm, ordersBlocks, ordersApi, and Ship settle enforce UX, validation, and <= 30 bridge budget', async () => {
  const { orders, api, admin } = await seedMemory('o1');

  // 1. First completion form has NO notifyCustomer toggle.
  const firstForm = completeForm(await orders.get('o1'));
  assert.equal(validateBlocks(firstForm.blocks).valid, true);
  const firstFields = firstForm.blocks.find(b => b.type === 'form').fields;
  assert.equal(firstFields.some(f => f.action_id === 'notifyCustomer'), false);

  // 2. Private API rejects non-boolean notifyCustomer even on first completion, without mutating storage.
  for (const bad of ['true', 'false', 1, 0, null, {}]) {
    await assert.rejects(api({ action: 'complete', orderId: 'o1', version: 1, tracking: 'T1', notifyCustomer: bad }), /Invalid orders request/);
  }
  assert.equal((await orders.get('o1')).revision, 1);

  // Complete via API (first completion), reopen after 60s.
  assert.equal((await api({ action: 'complete', orderId: 'o1', version: 1, carrier: 'USPS', tracking: 'INIT-1', notifyCustomer: false })).result, 'saved');
  assert.equal(await reopenOrder(orders, 'o1', 2, Date.now() + 70_000), 'saved');

  // 3. Re-completion form below cap renders pre-checked toggle with exact label & description.
  const reForm = completeForm(await orders.get('o1'));
  assert.equal(validateBlocks(reForm.blocks).valid, true);
  const toggleField = reForm.blocks.find(b => b.type === 'form').fields.find(f => f.action_id === 'notifyCustomer');
  assert.deepEqual(toggleField, {
    type: 'toggle',
    action_id: 'notifyCustomer',
    label: 'Email updated tracking to customer',
    description: 'Only sent if tracking has changed',
    initial_value: true,
  });

  // Validation error preserves unchecked preference.
  const failedForm = await admin({
    type: 'form_submit',
    action_id: 'orders.complete:3:o1',
    values: { carrier: 'USPS', tracking: 'x'.repeat(65), notifyCustomer: false },
  });
  assert.equal(validateBlocks(failedForm.blocks).valid, true);
  assert.equal(failedForm.blocks.find(b => b.type === 'form').fields.find(f => f.action_id === 'notifyCustomer').initial_value, false);

  // Submitting unchecked suppresses minting via ordersBlocks.
  await admin({
    type: 'form_submit',
    action_id: 'orders.complete:3:o1',
    values: { carrier: 'USPS', tracking: 'SILENT-2', notifyCustomer: false },
  });
  assert.equal((await orders.get('o1')).trackKey, undefined);
  assert.equal((await orders.get('o1')).trackSeq, 0);

  // Submitting via API with notifyCustomer omitted defaults to true on re-completion and mints.
  assert.equal(await reopenOrder(orders, 'o1', 4, Date.now() + 140_000), 'saved');
  const apiDone = await api({ action: 'complete', orderId: 'o1', version: 5, carrier: 'UPS', tracking: 'API-2' });
  assert.equal(apiDone.result, 'saved');
  assert.equal((await orders.get('o1')).trackSeq, 1);
  assert.ok((await orders.get('o1')).trackKey);

  // 4. Re-completion form at cap (>= 5) omits toggle and shows a note instead.
  const capped = { ...(await orders.get('o1')), completed: undefined, shippedKey: undefined, trackKey: undefined, trackSeq: 5 };
  const capForm = completeForm(capped);
  assert.equal(validateBlocks(capForm.blocks).valid, true);
  assert.equal(capForm.blocks.find(b => b.type === 'form').fields.some(f => f.action_id === 'notifyCustomer'), false);
  assert.ok(capForm.blocks.some(b => b.type === 'context' && /limit \(5\)/i.test(b.text)));

  // 5. Ship settle auto-notifies on replacement label with new tracking, stays silent on identical tracking, and stays <= 28 calls.
  const shipMem = ordersMemory();
  const shipNumbers = ordersMemory();
  await createPaidOrderReceiver(shipMem, shipNumbers).receive(paidOrder('o-ship'));
  const metered = meteredCollection(shipMem);
  const settle = labels => fulfillment({ input: { op: 'settle', labels, taken: [] } }, { storage: { [ORDERS_COLLECTION]: metered.proxy } }, async () => new Map());

  metered.reset();
  assert.deepEqual((await settle([{ eventId: 'e1', orderId: 'o-ship', version: 1, carrier: 'USPS', tracking: 'LBL-1' }])).done, ['e1']);
  assert.ok(metered.count() <= 28, `initial settle calls=${metered.count()}`);
  assert.equal((await shipMem.get('o-ship')).trackKey, undefined);
  assert.equal((await shipMem.get('o-ship')).trackSeq, 0);

  // Reopen after 60s and settle replacement label with new tracking -> mints automatically.
  metered.reset();
  assert.equal(await reopenOrder(metered.proxy, 'o-ship', 2, Date.now() + 70_000), 'saved');
  assert.ok(metered.count() <= 28, `reopen calls=${metered.count()}`);

  metered.reset();
  assert.deepEqual((await settle([{ eventId: 'e2', orderId: 'o-ship', version: 3, carrier: 'UPS', tracking: 'LBL-2' }])).done, ['e2']);
  assert.ok(metered.count() <= 28, `replacement settle calls=${metered.count()}`);
  assert.equal((await shipMem.get('o-ship')).trackSeq, 1);
  assert.ok((await shipMem.get('o-ship')).trackKey);

  // Duplicate settle mints nothing.
  assert.deepEqual((await settle([{ eventId: 'e2-dup', orderId: 'o-ship', version: 3, carrier: 'UPS', tracking: 'LBL-3' }])).done, ['e2-dup']);
  assert.equal((await shipMem.get('o-ship')).trackSeq, 1);

  // Reopen and settle replacement label with identical normalized tracking after confirmed settle -> still mints because reopen withdrew unconfirmed trackKey!
  // Then after confirmed non-mint completion, identical tracking stays silent.
  assert.equal(await reopenOrder(shipMem, 'o-ship', 4, Date.now() + 140_000), 'saved');
  assert.equal((await shipMem.get('o-ship')).notifiedConfirmed, false);
  // Complete with same tracking -> mints seq=2 because previous trackKey was withdrawn.
  assert.deepEqual((await settle([{ eventId: 'e3', orderId: 'o-ship', version: 5, carrier: 'ups', tracking: 'lbl-2' }])).done, ['e3']);
  assert.equal((await shipMem.get('o-ship')).trackSeq, 2);

  // Malformed new fields rejected by checkOrder.
  for (const bad of [
    { trackSeq: -1 },
    { trackSeq: 1.5 },
    { trackKey: 123 },
    { notified: { carrier: 'usps' } },
    { notifiedConfirmed: 'yes' },
    { settledOnce: 1 },
  ]) {
    assert.throws(() => checkOrder({ id: 'o1', data: { paidOrder: paidOrder('o1'), ...bad } }), /Invalid order/);
  }
});

test('built sandbox courier/outbox serves order.tracking_updated over SQLite trackKey index with frozen order.shipped and <= 7,500 B fit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'commerce-tracking-outbox-'));
  const url = `file:${join(dir, 'store.db')}`;
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  const runtime = await EmDashRuntime.create({
    config: { database: { entrypoint: `commerce-tracking-${crypto.randomUUID()}`, type: 'sqlite', config: { url } } },
    plugins: [adaptSandboxEntry(definition, descriptor)],
    createDialect: () => createDialect({ url }),
    createStorage: null,
    createScheduler: null,
    sandboxEnabled: false,
    sandboxedPluginEntries: [],
  });
  try {
    await runtime.ensureStorageIndexesSynced();
    const orders = new PluginStorageRepository(runtime.db, ID, 'orders', descriptor.storage.orders.indexes);
    const call = (route, body, user) => runtime.handlePluginApiRoute(
      ID, 'POST', route,
      new Request('https://shop.test/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      user,
    );
    const owner = async (action, orderId, extra = {}) => {
      const shown = await call('orders', { action: 'show', orderId }, EDITOR);
      const res = await call('orders', { action, orderId, version: shown.data.order.version, ...extra }, EDITOR);
      assert.equal(res.data?.result, 'saved', JSON.stringify(res));
    };
    const since = (topic, after = null, limit = 50) =>
      call('courier/outbox', { courier: 1, op: 'since', topic, after, limit });

    // Verify SQLite uses the declared trackKey index.
    let captured;
    const watched = runtime.db.withPlugin({
      transformQuery({ node, queryId }) { captured = { node, queryId }; return node; },
      async transformResult({ result }) { return result; },
    });
    await new PluginStorageRepository(watched, ID, 'orders', descriptor.storage.orders.indexes)
      .query({ where: { trackKey: { gt: '' } }, orderBy: { trackKey: 'asc' }, limit: 2 });
    const compiled = runtime.db.getExecutor().compileQuery(captured.node, captured.queryId);
    const plan = (await runtime.db.executeQuery({ ...compiled, sql: 'EXPLAIN QUERY PLAN ' + compiled.sql })).rows.map(r => r.detail).join('; ');
    assert.match(plan, /USING INDEX \S*trackKey\S* .*>/, plan);

    // Seed normal order + 60-line large order to verify 7,500 B fit.
    const orderId = 'order:26ec28d1-8903-4266-b43d-2f61deca278d';
    const bigId = 'order:big-60-lines';
    await orders.put(orderId, { paidOrder: paidOrder(orderId, 'ana@buyer.test', 'Ana Buyer', [['mug', 'Mug']]), emailKey: 'ana@buyer.test', number: 1001, revision: 1 });
    await orders.put(bigId, {
      paidOrder: paidOrder(bigId, 'big@buyer.test', 'Big Buyer', Array.from({ length: 60 }, (_, i) => ['item-' + i, 'Item ' + i + ' ' + '茶'.repeat(250)])),
      emailKey: 'big@buyer.test', number: 1002, revision: 1,
    });

    // First completions -> order.shipped only, zero order.tracking_updated.
    await owner('complete', orderId, { carrier: 'USPS', tracking: '9400 0001' });
    await owner('complete', bigId, { carrier: 'USPS', tracking: '9400 BIG 1' });
    skew = 61_000;
    const shipped1 = (await since('order.shipped')).data;
    assert.deepEqual(shipped1.items.map(i => i.id), [`${orderId}:shipped`, `${bigId}:shipped`]);
    assert.equal('seq' in shipped1.items[0].data, false, 'order.shipped stays frozen without seq');
    assert.equal('updatedAt' in shipped1.items[0].data, false, 'order.shipped stays frozen without updatedAt');
    assert.equal((await since('order.tracking_updated')).data.items.length, 0);

    // Reopen (settled at +61s) + re-complete at current clock -> settles after 60s on order.tracking_updated.
    await owner('reopen', orderId);
    await owner('reopen', bigId);
    skew = 0;
    await owner('complete', orderId, { carrier: 'UPS', tracking: '1Z 999 AA1' });
    await owner('complete', bigId, { carrier: 'FedEx', tracking: '7777 8888' });
    assert.equal((await since('order.tracking_updated')).data.items.length, 0, 'nothing emitted within 60s settle window');

    skew = 61_000;
    let queries = 0;
    const origExec = runtime.db.getExecutor().executeQuery.bind(runtime.db.getExecutor());
    runtime.db.getExecutor().executeQuery = async (...args) => { queries++; return origExec(...args); };
    const updPage = (await since('order.tracking_updated')).data;
    assert.ok(queries <= 30, `outbox queries=${queries}`);
    assert.equal(updPage.items.length, 2);

    const normal = updPage.items.find(i => i.data.orderId === orderId);
    const big = updPage.items.find(i => i.data.orderId === bigId);
    assert.equal(normal.id, `${orderId}:tracking:1`);
    assert.ok(normal.id.length <= 200);
    assert.equal(normal.at, normal.data.updatedAt);
    assert.deepEqual(normal.data, {
      orderId,
      number: 1001,
      test: true,
      seq: 1,
      updatedAt: normal.at,
      email: 'ana@buyer.test',
      name: 'Ana Buyer',
      carrier: 'UPS',
      tracking: '1Z 999 AA1',
      lines: [{ productId: 'mug', productName: 'Mug', quantity: 1 }],
    });

    const bytes = item => new TextEncoder().encode(JSON.stringify(item)).length;
    assert.equal(big.id, `${bigId}:tracking:1`);
    assert.ok(bytes(big) <= 7500, `big tracking item=${bytes(big)} B`);
    assert.equal(big.data.lines.length + big.data.moreLines, 60);

    // Bookmark advances cleanly and durably records courier ack for delivered tracking keys.
    queries = 0;
    const caughtUp = (await since('order.tracking_updated', updPage.next)).data;
    assert.ok(queries <= 30, `ack queries=${queries}`);
    assert.deepEqual(caughtUp, { courier: 1, items: [], next: updPage.next, more: false });

    // Delivered update reopened + re-completed with identical normalized tracking (manual admin UI + Ship settle):
    // must preserve notifiedConfirmed=true, emit no duplicate tracking:2, and not burn the 5-update allowance.
    const shownAfterAck = (await call('orders', { action: 'show', orderId }, EDITOR)).data.order;
    await call('admin', { type: 'block_action', page: '/orders', action_id: `orders.reopen:${shownAfterAck.version}:${encodeURIComponent(orderId)}` }, EDITOR);
    let afterReopen = await orders.get(orderId);
    assert.equal(afterReopen.notifiedConfirmed, true, 'delivered tracking stays confirmed across reopen');
    assert.equal(afterReopen.trackSeq, 1);

    skew = 0;
    await call('admin', {
      type: 'form_submit',
      page: '/orders',
      action_id: `orders.complete:${afterReopen.revision}:${encodeURIComponent(orderId)}`,
      values: { carrier: '  ups ', tracking: '1z999aa1', notifyCustomer: true },
    }, EDITOR);
    let afterSameManual = await orders.get(orderId);
    assert.equal(afterSameManual.trackSeq, 1, 'identical manual re-completion does not increment trackSeq');
    assert.equal(afterSameManual.trackKey, undefined, 'identical manual re-completion sets no trackKey');

    skew = 61_000;
    assert.equal((await since('order.tracking_updated', updPage.next)).data.items.length, 0, 'no duplicate tracking:2 after manual same-tracking re-completion');

    // Reopen again via orders API and settle identical tracking via Ship fulfillment door -> still silent.
    await owner('reopen', orderId);
    assert.equal((await orders.get(orderId)).notifiedConfirmed, true);
    const revBeforeShip = (await orders.get(orderId)).revision;
    skew = 0;
    const shipSame = await call('fulfillment', {
      op: 'settle',
      labels: [{ eventId: 'lbl-same-1', orderId, version: revBeforeShip, carrier: 'UPS', tracking: '1Z 999 AA1' }],
    });
    assert.deepEqual(shipSame.data, { done: ['lbl-same-1'] });
    const afterSameShip = await orders.get(orderId);
    assert.equal(afterSameShip.trackSeq, 1, 'identical Ship settle does not increment trackSeq');
    assert.equal(afterSameShip.trackKey, undefined, 'identical Ship settle sets no trackKey');
    skew = 61_000;
    assert.equal((await since('order.tracking_updated', updPage.next)).data.items.length, 0, 'no duplicate tracking:2 after Ship same-tracking settle');

    // Genuine change still mints seq: 2 cleanly.
    await owner('reopen', orderId);
    skew = 0;
    await owner('complete', orderId, { carrier: 'FedEx', tracking: '7777 8888' });
    assert.equal((await orders.get(orderId)).trackSeq, 2);
    skew = 61_000;
    const upd2 = (await since('order.tracking_updated', updPage.next)).data;
    assert.deepEqual(upd2.items.map(i => i.id), [`${orderId}:tracking:2`]);

    // Reopening BEFORE courier acknowledges seq: 2 (after 60s, no subsequent `after: upd2.next` poll)
    // still marks notifiedConfirmed=false so re-completing with the same tracking mints seq: 3.
    await owner('reopen', orderId);
    assert.equal((await orders.get(orderId)).notifiedConfirmed, false, 'unacknowledged tracking key rolls back confirmation');
    skew = 0;
    await owner('complete', orderId, { carrier: 'FedEx', tracking: '7777 8888' });
    assert.equal((await orders.get(orderId)).trackSeq, 3);
    skew = 61_000;
    const upd3 = (await since('order.tracking_updated', updPage.next)).data;
    assert.deepEqual(upd3.items.map(i => i.id), [`${orderId}:tracking:3`]);

    // order.shipped still uses frozen `<orderId>:shipped` id so unmodified Reviews remains 1-row/1-invite.
    const shipped2 = (await since('order.shipped', shipped1.next)).data;
    assert.deepEqual(shipped2.items.map(i => i.id).sort(), [`${orderId}:shipped`, `${bigId}:shipped`].sort());
  } finally {
    Date.now = realNow;
    try { await runtime.db.destroy(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});
