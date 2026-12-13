// The built Registry bundle of Commerce, run in-process by a real EmDash runtime on Node's built-in SQLite: Orders reads
// kept orders one page at a time through the paidKey index (EmDash's own orderBy, cursor, where and count), so a store
// with more than 10,000 orders still lists them, and orders kept before paidKey existed still list (deepsec G1-02).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDialect } from 'emdash/db/sqlite';
import { adaptSandboxEntry } from 'emdash/internal/plugins/adapt-sandbox-entry';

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
const paidOrder = id => ({ schema: 'dinkuskit.commerce.paid-order/v1', orderId: id, receiptId: 'r-' + id, attemptId: 'a-' + id,
  paidAt: '2026-11-20T10:00:00Z', lines: [{ catalogItemId: 'mug', quantity: 1, name: 'Mug', unitPrice: usd('900') }], total: usd('900'), mode: 'test', paymentId: 'pi_x',
  contactSnapshot: { schema: 'dinkuskit.commerce.checkout-contact/v1', requirePhoneNumber: false, revision: null,
    contact: { email: 'shopper@buyer.test', delivery: { name: 'Shopper', line1: '1 Example Way', city: 'Testville', postalCode: '00000', country: 'US' } } } });

async function store() {
  const dir = mkdtempSync(join(tmpdir(), 'commerce-orders-paging-'));
  const url = `file:${join(dir, 'store.db')}`;
  const runtime = await EmDashRuntime.create({
    config: { database: { entrypoint: `commerce-orders-paging-${crypto.randomUUID()}`, type: 'sqlite', config: { url } } },
    plugins: [adaptSandboxEntry(definition, descriptor)],
    createDialect: () => createDialect({ url }), createStorage: null, createScheduler: null, sandboxEnabled: false, sandboxedPluginEntries: [],
  });
  await runtime.ensureStorageIndexesSynced();
  const orders = new PluginStorageRepository(runtime.db, ID, 'orders', descriptor.storage.orders.indexes);
  const call = async (route, body) => {
    const answer = await runtime.handlePluginApiRoute(ID, 'POST', route, new Request('https://shop.test/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), EDITOR);
    assert.equal(answer.success, true, JSON.stringify(answer.error));
    return answer.data;
  };
  return { orders, call, async stop() { try { await runtime.db.destroy(); } catch {} rmSync(dir, { recursive: true, force: true }); } };
}

const name = i => 'order-' + String(i).padStart(5, '0');
const keep = (orders, from, to, paidKey = true) => orders.putMany(Array.from({ length: to - from + 1 }, (_, k) => {
  const i = from + k, id = name(i);
  return { id, data: { paidOrder: paidOrder(id), emailKey: 'shopper@buyer.test', number: 1000 + i, revision: 1,
    ...(paidKey && { paidKey: new Date(Date.UTC(2026, 10, 1) + i * 1000).toISOString() + ' ' + id }) } };
}));
const page = view => view.blocks.flatMap(block => block.elements ?? []).filter(e => e.action_id?.startsWith('orders.open:')).map(e => decodeURIComponent(e.action_id.slice(12)));
const admin = (shop, interaction) => shop.call('admin', { page: '/orders', ...interaction });

test('Orders lists a store of 10,050 kept orders a page at a time, newest first, on EmDash storage', async () => {
  const shop = await store();
  try {
    await keep(shop.orders, 1, 10_050);
    const first = await shop.call('orders', { action: 'list' });
    assert.equal(first.total, 10_050);
    assert.deepEqual(first.orders.map(o => o.orderId), Array.from({ length: 50 }, (_, k) => name(k + 1)), 'agents read oldest first, in order-number order');
    assert.equal(first.next, 50);
    const last = await shop.call('orders', { action: 'list', offset: 10_000 });
    assert.deepEqual(last.orders.map(o => o.number), Array.from({ length: 50 }, (_, k) => 11_001 + k));
    assert.equal(Object.hasOwn(last, 'next'), false);
    assert.deepEqual((await shop.call('orders', { action: 'list', order: 'oldest' })).orders.map(o => o.orderId), first.orders.map(o => o.orderId), '"oldest" is the omitted order');
    const newest = await shop.call('orders', { action: 'list', order: 'newest' });
    assert.deepEqual([newest.total, newest.next], [10_050, 50]);
    assert.deepEqual(newest.orders.map(o => o.orderId), Array.from({ length: 50 }, (_, k) => name(10_050 - k)), 'agents can read newest first, like the owner');
    const newestLast = await shop.call('orders', { action: 'list', order: 'newest', offset: 10_000 });
    assert.deepEqual(newestLast.orders.map(o => o.number), Array.from({ length: 50 }, (_, k) => 1050 - k));
    assert.equal(Object.hasOwn(newestLast, 'next'), false);
    const view = await admin(shop, { type: 'page_load' });
    assert.deepEqual(page(view), Array.from({ length: 25 }, (_, k) => name(10_050 - k)), 'the owner sees the newest 25');
    assert.doesNotMatch(JSON.stringify(view), /Orders unavailable/);
    console.log('orders paging proof', JSON.stringify({ kept: first.total, agentFirst: first.orders[0].orderId, agentLast: last.orders.at(-1).orderId, ownerFirst: page(view)[0] }));
  } finally {
    await shop.stop();
  }
});

test('the status filter and orders kept before paidKey existed both work on EmDash storage', async () => {
  const shop = await store();
  try {
    await keep(shop.orders, 1, 130);
    await keep(shop.orders, 131, 132, false);
    const shown = await shop.call('orders', { action: 'show', orderId: name(7) });
    assert.equal((await shop.call('orders', { action: 'complete', orderId: name(7), version: shown.order.version })).result, 'saved');
    const done = await shop.call('orders', { action: 'list', status: 'completed' });
    assert.deepEqual([done.total, done.orders.map(o => o.orderId)], [1, [name(7)]]);
    const open = await shop.call('orders', { action: 'list', status: 'processing', offset: 100 });
    assert.equal(open.total, 131);
    // Ascending, a missing paidKey sorts after every value: the two older orders come last for agents.
    assert.deepEqual(open.orders.slice(-3).map(o => o.orderId), [name(130), name(131), name(132)]);
    // Descending, the owner's newest-first list shows them first.
    assert.deepEqual(page(await admin(shop, { type: 'page_load' })).slice(0, 3), [name(132), name(131), name(130)]);
    // The route's "newest" is that same descending read, status filter and paging included.
    const newest = await shop.call('orders', { action: 'list', order: 'newest' });
    assert.deepEqual([newest.total, newest.next, newest.orders.slice(0, 3).map(o => o.orderId)], [132, 50, [name(132), name(131), name(130)]]);
    assert.deepEqual((await shop.call('orders', { action: 'list', status: 'completed', order: 'newest' })).orders.map(o => o.orderId), [name(7)]);
    const openNewest = await shop.call('orders', { action: 'list', status: 'processing', order: 'newest', offset: 100 });
    assert.deepEqual([openNewest.total, openNewest.orders.length, openNewest.orders.slice(-3).map(o => o.orderId), Object.hasOwn(openNewest, 'next')],
      [131, 31, [name(3), name(2), name(1)], false]);
  } finally {
    await shop.stop();
  }
});

test('keyset cursor pagination handles concurrent new orders and mixed legacy/modern rows on real EmDash SQLite storage', async () => {
  const shop = await store();
  try {
    await keep(shop.orders, 1, 55);
    await keep(shop.orders, 901, 952, false);
    // Complete one legacy and one modern order to verify status + paidKey range queries together on SQLite.
    for (const id of [name(10), name(910)]) {
      const shown = await shop.call('orders', { action: 'show', orderId: id });
      assert.equal((await shop.call('orders', { action: 'complete', orderId: id, version: shown.order.version })).result, 'saved');
    }

    const walk = async (order, status, betweenPages) => {
      const ids = [];
      let cursor;
      let pageNum = 0;
      do {
        const page = await shop.call('orders', { action: 'list', order, ...(status ? { status } : {}), ...(cursor ? { cursor } : {}) });
        if (cursor) assert.equal(Object.hasOwn(page, 'next'), false);
        ids.push(...page.orders.map(o => o.orderId));
        cursor = page.nextCursor;
        pageNum++;
        if (betweenPages) await betweenPages(pageNum);
      } while (cursor);
      return ids;
    };

    const legacyDesc = Array.from({ length: 52 }, (_, k) => name(952 - k));
    const modernDesc = Array.from({ length: 55 }, (_, k) => name(55 - k));

    // Walk newest-first while a brand-new order (#56) arrives after page 2 (once inside modern paidKey rows).
    const newestIds = await walk('newest', undefined, async pageNum => {
      if (pageNum === 2) await keep(shop.orders, 56, 56);
    });
    assert.deepEqual(newestIds, [...legacyDesc, ...modernDesc], 'concurrent newest arrival never duplicates or skips rows');
    assert.equal(new Set(newestIds).size, newestIds.length);

    // Walk oldest-first with status=processing while another new order (#57) arrives after page 1.
    const oldestOpen = await walk('oldest', 'processing', async pageNum => {
      if (pageNum === 1) await keep(shop.orders, 57, 57);
    });
    const expectedOldestOpen = [
      ...Array.from({ length: 57 }, (_, k) => name(k + 1)).filter(id => id !== name(10)),
      ...Array.from({ length: 52 }, (_, k) => name(901 + k)).filter(id => id !== name(910)),
    ];
    assert.deepEqual(oldestOpen, expectedOldestOpen, 'oldest-first picks up concurrent arrival and bridges cleanly into legacy rows');
    assert.equal(new Set(oldestOpen).size, oldestOpen.length);

    // Verify completed-only cursor walk too.
    assert.deepEqual(await walk('newest', 'completed'), [name(910), name(10)]);
    assert.deepEqual(await walk('oldest', 'completed'), [name(10), name(910)]);
  } finally {
    await shop.stop();
  }
});
