import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import test from 'node:test';
import { z } from 'astro/zod';
import plugin from '../../../.tmp/registry-bundle/extracted/backend.js';
import manifest from '../../../.tmp/registry-bundle/extracted/manifest.json' with { type: 'json' };
import { runtimeFixture, SITE } from '../checkout/registry-runtime.mjs';
import { shop } from './catalog-store.mjs';

const editor = { id: 'editor', role: 40 }, admin = { id: 'owner', role: 50 };
const tool = name => manifest.mcp.tools.find(t => t.name === 'dinkus_catalog_' + name);
const list = tool('list'), show = tool('show'), update = tool('update_price');
const call = (t, input, user, ctx) => plugin.routes[t.route].handler({ user, input }, ctx);
const key = randomBytes(32);
const money = minor => ({ currency: 'USD', minor });
const prices = { id: 'hat', currency: 'USD', regularMinor: 1234, saleMinor: 999 };
function signed(expectedRevision, patch = {}) {
  const input = { ...prices, expectedRevision, idempotencyKey: randomBytes(16).toString('hex'), expires: Math.floor(Date.now() / 1000) + 120, ...patch };
  const { id, currency, regularMinor, saleMinor, expires } = input;
  const message = [update.name, SITE, admin.id, id, currency, regularMinor, saleMinor, expectedRevision, expires, input.idempotencyKey];
  return { ...input, approval: createHmac('sha256', key).update(JSON.stringify(message)).digest('hex') };
}

test('MCP: all three tools have private POST routes; only price is destructive and requires plugins:manage', () => {
  assert.equal(plugin.mcp, undefined, 'the CLI strips build-only tool metadata from the worker');
  assert.equal(manifest.mcp.tools.length, 3);
  for (const t of [list, show, update]) {
    const r = plugin.routes[t.route];
    assert.equal(r.public, false);
    assert.deepEqual(r.methods, ['POST']);
    assert.equal(t.permission, r.permission);
    assert.equal(r.permission, t === update ? 'plugins:manage' : 'content:edit_any');
    assert.equal(t.destructive, t === update);
  }
});

test('MCP: packaged handlers reject wrong roles, missing or changed write grants and write input on reads', async () => {
  for (const t of [list, show]) {
    for (const user of [undefined, { id: 'author', role: 30 }]) await assert.rejects(call(t, {}, user), { status: 403 });
    await assert.rejects(call(t, { id: 'hat', op: 'prices' }, editor), { status: 400 });
  }
  const approved = signed('catalog:1');
  const ctx = { site: { url: SITE }, settings: { get: async name => name === 'catalog_price_key' ? key.toString('hex') : null } };
  for (const user of [undefined, editor, { id: admin.id, role: 40 }, { ...admin, id: 'other' }]) {
    await assert.rejects(call(update, approved, user, ctx), { status: 403, code: 'FORBIDDEN' });
  }
  for (const input of [prices, { ...approved, regularMinor: 2222 }, signed('catalog:1', { expires: 0 })]) {
    await assert.rejects(call(update, input, admin, ctx), { status: 403 });
  }
  await assert.rejects(call(update, approved, admin, { ...ctx, settings: { get: async () => null } }), { status: 403 });
});

test('MCP: expiry guidance is only for a verified Admin command, strictly after its expiry second', async t => {
  const expires = 1_800_000_000;
  const clock = t.mock.method(Date, 'now', () => (expires + 1) * 1000);
  const { ctx } = shop();
  ctx.settings = { get: async () => key.toString('hex') };
  const items = ctx.storage.catalog_items;
  await items.put('hat', { recordKind: 'catalog-item', itemId: 'hat' });
  const input = signed('catalog:1', { expires });
  const denied = { status: 403, code: 'FORBIDDEN', message: 'FORBIDDEN: Not authorized' };
  await assert.rejects(call(update, input, admin, ctx), {
    ...denied, message: 'FORBIDDEN: Approval expired; review product and reapprove.',
  });
  const badSignature = (input.approval[0] === '0' ? '1' : '0') + input.approval.slice(1);
  await assert.rejects(call(update, { ...input, approval: badSignature }, admin, ctx), denied);
  await assert.rejects(call(update, { ...input, id: 'shoe' }, admin, ctx), denied);
  await assert.rejects(call(update, input, { ...admin, role: editor.role }, ctx), denied);
  await assert.rejects(call(update, input, { ...admin, id: 'other' }, ctx), denied);
  await assert.rejects(call(update, input, admin, { ...ctx, site: { url: SITE + '/other' } }), denied);
  await assert.rejects(call(update, input, admin, { ...ctx, settings: { get: async () => null } }), denied);
  assert.equal((await items.getVersioned('hat')).revision, '1');
  clock.mock.mockImplementation(() => expires * 1000);
  assert.deepEqual(await call(update, input, admin, ctx), prices);
});

test('MCP: handler itself requires a product revision, USD and safe integer cents, sale below regular', async () => {
  for (const price of [{ currency: 'EUR' }, { regularMinor: '1234' }, { regularMinor: 1234.56 }, { regularMinor: 2 ** 53 },
    { saleMinor: -1 }, { saleMinor: 1.1 }, { saleMinor: 1234 }, { saleMinor: 1500 }, { stockStatus: 'in-stock' }, { idempotencyKey: '__proto__' }, { idempotencyKey: 1 }]) {
    await assert.rejects(call(update, signed('catalog:1', price), admin), { status: 400 });
  }
  for (const rev of [null, '', '1', 'catalog:']) await assert.rejects(call(update, signed(rev), admin), { status: 400 });
});

test('MCP: a lost product CAS after validation is never retried', async () => {
  const { ctx } = shop();
  ctx.settings = { get: async () => key.toString('hex') };
  const items = ctx.storage.catalog_items;
  await items.put('hat', { recordKind: 'catalog-item', itemId: 'hat' });
  let attempts = 0;
  items.compareAndSet = async (id, revision) => {
    assert.deepEqual([id, revision], ['hat', '1']);
    attempts++;
    return { applied: false };
  };
  await assert.rejects(call(update, signed('catalog:1'), admin, ctx), { status: 409, code: 'COMMAND_CONFLICT' });
  assert.equal(attempts, 1);
  assert.equal((await items.get('hat')).catalogData, undefined);
});

test('MCP: Registry workerd reads, updates and clears sale with real SQLite CAS; stale approvals fail', async t => {
  const state = await runtimeFixture({ artifactManifest: manifest });
  t.after(() => state.close());
  const items = state.collections.catalog_items;
  const run = async (tool, input, user) => {
    const result = await state.door(tool.route, z.fromJSONSchema(tool.inputSchema).parse(input), user);
    return z.fromJSONSchema(tool.outputSchema).parse(result);
  };
  const prior = await items.getVersioned('hat');
  const hat = { id: 'hat', name: 'Hat', sku: 'HAT', price: money('250'), onSale: false, availability: 'in-stock', sellable: true };
  assert.deepEqual(await run(list, {}, editor), { products: [hat], nextCursor: null });
  assert.deepEqual(await run(show, { id: 'hat' }, admin), { ...hat, choices: [] });
  await assert.rejects(run(show, { id: 'missing' }, editor), /NOT_FOUND/);
  assert.deepEqual(await items.getVersioned('hat'), prior);
  const input = signed('catalog:' + prior.revision);
  await assert.rejects(run(update, input, admin), /FORBIDDEN/);
  await state.settings.set('catalog_price_key', key.toString('hex'));
  await assert.rejects(run(update, input, editor), /FORBIDDEN/);
  assert.deepEqual(await run(update, input, admin), prices);
  const saved = await items.getVersioned('hat');
  const { price } = saved.value.catalogData.items.hat;
  assert.deepEqual([price.regular, price.sale], [money('1234'), money('999')]);
  assert.deepEqual(await run(show, { id: 'hat' }, editor), { ...hat, price: money('999'), onSale: true, choices: [] });
  assert.deepEqual(await run(update, input, admin), prices, 'exact retry');
  await assert.rejects(run(update, signed(input.expectedRevision), admin), /COMMAND_CONFLICT/);
  await assert.rejects(run(update, signed('catalog:' + saved.revision, { idempotencyKey: input.idempotencyKey, saleMinor: 777 }), admin), /COMMAND_CONFLICT/);
  assert.deepEqual(await items.getVersioned('hat'), saved);
  await run(update, signed('catalog:' + saved.revision, { saleMinor: null }), admin);
  assert.deepEqual(await run(update, input, admin), prices, 'later changes survive delayed retries');
  assert.deepEqual(await run(list, {}, admin), { products: [{ ...hat, price: money('1234') }], nextCursor: null });
  assert.deepEqual(state.counts, { network: 0, scheduler: 0 });
});

test('MCP: simultaneous identical writes commit once, with a durable receipt even at the same price', async () => {
  const { ctx } = shop();
  ctx.settings = { get: async () => key.toString('hex') };
  const items = ctx.storage.catalog_items;
  await items.put('hat', { recordKind: 'catalog-item', itemId: 'hat' });
  const first = signed('catalog:1');
  const save = input => call(update, input, admin, ctx);
  assert.deepEqual(await Promise.all([save(first), save(first)]), [prices, prices]);
  assert.equal((await items.getVersioned('hat')).revision, '2');
  const again = signed('catalog:2');
  await save(again);
  const stored = await items.getVersioned('hat');
  assert.equal(stored.revision, '3');
  assert.equal(Object.keys(stored.value.catalogData.priceReceipts).length, 2);
  assert.ok(!JSON.stringify(stored).includes(first.approval));
  await assert.rejects(save({ ...again, idempotencyKey: first.idempotencyKey }), { status: 403 });
  await assert.rejects(save({ ...first, expires: first.expires + 1 }), { status: 403 });
  await assert.rejects(save(signed('catalog:3', { expires: Math.floor(Date.now() / 1000) + 600 })), { status: 403 });
  await assert.rejects(call(update, first, admin, { ...ctx, site: { url: 'https://another.example.test' } }), { status: 403 });
  assert.deepEqual(await items.getVersioned('hat'), stored);
});

test('MCP: a suggested price and the plugin grant are not approval, even for an Admin', async () => {
  const approved = signed('catalog:1');
  const ctx = { site: { url: SITE }, settings: { get: async () => key.toString('hex') } };
  // No storage at all: neither invalid commands nor suggestions can reach the catalog.
  const suggestion = { ...approved }; delete suggestion.approval;
  for (const change of [null, { id: 'shoe' }, { saleMinor: null }, { expectedRevision: 'catalog:2' },
    { approval: '0'.repeat(64) }, { approval: 'A'.repeat(64) }]) {
    await assert.rejects(call(update, change ? { ...approved, ...change } : suggestion, admin, ctx), { status: 403 });
  }
  for (const t of [list, show]) {
    await assert.rejects(call(t, approved, admin, ctx), { status: 400 });
  }
  for (const value of ['', key.toString('hex').slice(2), 'g'.repeat(64), randomBytes(32).toString('hex')]) {
    await assert.rejects(call(update, approved, admin, { ...ctx, settings: { get: async () => value } }), { status: 403 });
  }
});

test('MCP: competing signed prices for a choice share one root CAS and only the winner gets a receipt', async () => {
  const { ctx } = shop();
  ctx.settings = { get: async () => key.toString('hex') };
  const items = ctx.storage.catalog_items;
  await items.put('hats', { recordKind: 'catalog-item', itemId: 'hats', variantProduct: { members: [{ catalogItemId: 'hat' }] } });
  await items.put('hat', { recordKind: 'catalog-item', itemId: 'hat', variantProductId: 'hats' });
  const child = await items.getVersioned('hat');
  const commands = [signed('catalog:1'), signed('catalog:1', { regularMinor: 0, saleMinor: null })];
  const results = await Promise.allSettled(commands.map(input => call(update, input, admin, ctx)));
  const winner = results.findIndex(r => r.status === 'fulfilled');
  assert.notEqual(winner, -1);
  assert.equal(results[1 - winner].reason.code, 'COMMAND_CONFLICT');
  const root = await items.getVersioned('hats');
  assert.equal(root.revision, '2');
  assert.deepEqual(Object.keys(root.value.catalogData.priceReceipts), [commands[winner].idempotencyKey]);
  assert.equal(root.value.catalogData.items.hat.price.regular.minor, String(commands[winner].regularMinor));
  assert.deepEqual(await items.getVersioned('hat'), child);
  assert.equal(await ctx.storage.catalog_prices.get('hat'), null);
});

test('MCP: losing the response after the root commits cannot apply the change again', async () => {
  const { ctx } = shop();
  ctx.settings = { get: async () => key.toString('hex') };
  const items = ctx.storage.catalog_items;
  await items.put('hat', { recordKind: 'catalog-item', itemId: 'hat' });
  const cas = items.compareAndSet.bind(items);
  let writes = 0;
  items.compareAndSet = async (...args) => {
    writes++;
    await cas(...args);
    throw new Error('connection lost after commit');
  };
  const input = signed('catalog:1');
  assert.deepEqual(await call(update, input, admin, ctx), prices);
  assert.deepEqual(await call(update, input, admin, ctx), prices);
  assert.equal(writes, 1);
});
