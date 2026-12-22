import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDialect } from 'emdash/db/sqlite';
import { adaptSandboxEntry } from 'emdash/internal/plugins/adapt-sandbox-entry';
import descriptor from '../../../dist/sandbox/index.mjs';
import definition from '../../../dist/sandbox/plugin.mjs';

// Commerce has no Product category panel and never reads the editor's unsaved draft. A page's product_category is an
// ordinary EmDash field that Commerce leaves alone, and a new product is named from the saved page.
registerHooks({
  resolve: (specifier, context, next) => specifier.startsWith('virtual:emdash/') ? { url: 'data:text/javascript,export const devServer = false; export default undefined;', shortCircuit: true } : next(specifier, context),
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.includes('/node_modules/emdash/dist/') || !loaded.source) return loaded;
    return { ...loaded, source: String(loaded.source).replaceAll('import.meta.env', '({ DEV: false, PROD: true })') };
  },
});
const { EmDashRuntime, dispatchPluginEditorExtensionApiRequest } = await import('emdash/internal/plugin-test-runtime');
const { SchemaRegistry } = await import('emdash');

const ID = 'dinkus-commerce';
const EDITOR = { id: 'editor', email: 'editor@shop.test', name: 'Editor', role: 40, createdAt: new Date() };
const ok = (result) => { assert.equal(result.success, true, JSON.stringify(result.error)); return result.data; };

/** A store on the built Registry plugin whose Products pages keep drafts and revisions, as the Template Store's do. */
async function store(t) {
  const dir = mkdtempSync(join(tmpdir(), 'commerce-category-')), url = `file:${join(dir, 'db.sqlite')}`;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = await EmDashRuntime.create({
    config: { database: { entrypoint: `commerce-category-${crypto.randomUUID()}`, type: 'sqlite', config: { url } } },
    plugins: [adaptSandboxEntry(definition, descriptor)],
    createDialect: () => createDialect({ url }), createStorage: null, createScheduler: null, sandboxEnabled: false, sandboxedPluginEntries: [],
  });
  t.after(async () => { try { await runtime.db.destroy(); } catch { /* already closed */ } });
  await runtime.ensureStorageIndexesSynced();
  const schema = new SchemaRegistry(runtime.db);
  await schema.createCollection({ slug: 'products', label: 'Products', labelSingular: 'Product', supports: ['drafts', 'revisions'] });
  for (const slug of ['title', 'product_category']) await schema.createField('products', { slug, label: slug, type: 'string' });
  return {
    runtime,
    async page(data) { return ok(await runtime.handleContentCreate('products', { data })).item.id; },
    async publish(id) { return ok(await runtime.handleContentPublish('products', id)); },
    /** The store's publish check, as the template calls it for a signed-in Editor. */
    async setOnSale(body) {
      return ok(await runtime.handlePluginApiRoute(ID, 'POST', 'catalog-items/set-on-sale', new Request('https://shop.test/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), EDITOR));
    },
    async category(id) { return ok(await runtime.handleContentGet('products', id)).item.data.product_category; },
    /** The Dinkus Commerce panel as the content editor asks for it, through EmDash's own dispatcher. */
    async panel(entryId, interaction) {
      const request = new Request(`https://shop.test/_emdash/api/plugins/${ID}/editor/panel/product/products/${entryId}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-EmDash-Request': '1' }, body: JSON.stringify(interaction) });
      const response = await dispatchPluginEditorExtensionApiRequest({ runtime, pluginId: ID, kind: 'panel', extensionId: 'product', collection: 'products', entryId, request, user: EDITOR });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body.data;
    },
  };
}
const firstForm = (out) => out.blocks.find((block) => block.type === 'form');
const field = (out, id) => firstForm(out).fields.find((entry) => entry.action_id === id);
const sell = (sku) => ({ type: 'form_submit', action_id: `sell:${crypto.randomUUID()}`, values: { regular: '12', sale: '', sku, stockStatus: 'in-stock', physical: true } });
const named = (out) => out.blocks.find((block) => block.type === 'fields')?.fields.find((field) => field.label === 'Name (page title)')?.value;

test('the built manifest asks for no editor draft access and no catalog host, and declares no category panel', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../../dist/sandbox/manifest.json', import.meta.url), 'utf8'));
  for (const built of [manifest, descriptor]) {
    assert.deepEqual(built.capabilities.filter((capability) => capability.startsWith('admin.editor-draft:')), []);
    assert.equal(built.allowedHosts.includes('catalog.dinkuskit.com'), false);
  }
  assert.deepEqual(manifest.admin.editorPanels.map(({ id, draft }) => [id, draft]), [['product', undefined], ['product-media', undefined]]);
  assert.equal(definition.routes['product-category-panel'], undefined);
});

test('a page\'s product_category survives making its product, later page saves and publishing', async (t) => {
  const shop = await store(t);
  const id = await shop.page({ title: 'Wool beanie', product_category: 'aa-2-17-2' });
  const made = await shop.panel(id, sell('BEANIE'));
  assert.equal(made.toast.type, 'success', JSON.stringify(made.toast));
  assert.equal(made.patch, undefined);
  assert.equal(await shop.category(id), 'aa-2-17-2');
  ok(await shop.runtime.handleContentUpdate('products', id, { data: { title: 'Warm wool beanie' } }));
  assert.equal(await shop.category(id), 'aa-2-17-2', 'saving another field keeps it');
  ok(await shop.runtime.handleContentUpdate('products', id, { data: { product_category: 'aa-2-17' } }));
  ok(await shop.runtime.handleContentPublish('products', id));
  assert.equal(await shop.category(id), 'aa-2-17', 'the field is still edited and published like any other');
});

test('a new product is named from its saved page, and an untitled page with no product name is refused', async (t) => {
  const shop = await store(t);
  const untitled = await shop.page({ title: '' });
  const refused = await shop.panel(untitled, sell('NONE'));
  assert.deepEqual(refused.toast, { type: 'error', message: 'Enter a product name.' });
  // EmDash keeps a rename in the page's draft until it is published, and content:read answers the page itself:
  // the product starts with the earlier title, and publishing the page sends the new one.
  const renamed = await shop.page({ title: 'First title' });
  ok(await shop.runtime.handleContentUpdate('products', renamed, { data: { title: 'Second title' } }));
  assert.equal(named(await shop.panel(renamed, sell('RENAMED'))), 'First title');
  const published = await shop.page({ title: 'First title' });
  ok(await shop.runtime.handleContentUpdate('products', published, { data: { title: 'Second title' } }));
  ok(await shop.runtime.handleContentPublish('products', published));
  assert.equal(named(await shop.panel(published, sell('PUBLISHED'))), 'Second title');
});

test('an initially untitled page with revisions makes its product once its title is saved, before publication', async (t) => {
  const shop = await store(t);
  const id = await shop.page({ title: '' });
  const opened = await shop.panel(id, { type: 'panel_load' });
  assert.equal(field(opened, 'name').initial_value, '', 'a page with no title asks for the product\'s name');
  // The merchant presses Save too early: refused, with the name field and everything typed still there.
  const action_id = firstForm(opened).submit.action_id;
  const typed = { name: '', regular: '48', sale: '', sku: '', stockStatus: 'in-stock', physical: true };
  const refused = await shop.panel(id, { type: 'form_submit', action_id, values: typed });
  assert.deepEqual(refused.toast, { type: 'error', message: 'Enter a product name.' });
  assert.equal(field(refused, 'name').initial_value, '');
  assert.equal(field(refused, 'regular').initial_value, '48');
  // They title the page and save it. EmDash holds that title in the draft revision, so content:read still answers the
  // empty one, and the panel keeps the field that finishes the job instead of asking for the save they just made.
  ok(await shop.runtime.handleContentUpdate('products', id, { data: { title: 'Linen shirt' } }));
  assert.equal(ok(await shop.runtime.handleContentGet('products', id)).item.status, 'draft');
  assert.ok(field(await shop.panel(id, { type: 'panel_load' }), 'name'));
  const made = await shop.panel(id, { type: 'form_submit', action_id: firstForm(refused).submit.action_id, values: { ...typed, name: ' Linen shirt ' } });
  assert.deepEqual(made.toast, { type: 'success', message: 'Draft made. Publish the page to sell it.' });
  assert.equal(named(made), 'Linen shirt');
  assert.match(made.blocks[0].fields.find(({ label }) => label === 'SKU').value, /^LINEN-SHIRT-/);
  // Publishing still names the product from the page.
  ok(await shop.runtime.handleContentUpdate('products', id, { slug: 'washed-linen-shirt', data: { title: 'Washed linen shirt' } }));
  const published = await shop.publish(id);
  await shop.setOnSale({ entryId: id, onSale: true, name: published.item.data.title });
  assert.equal(named(await shop.panel(id, { type: 'panel_load' })), 'Washed linen shirt');
});

test('a titled page never asks for a product name, and its title wins over one submitted', async (t) => {
  const shop = await store(t);
  const id = await shop.page({ title: 'Wool beanie' });
  assert.equal(field(await shop.panel(id, { type: 'panel_load' }), 'name'), undefined);
  const form = sell('BEANIE');
  assert.equal(named(await shop.panel(id, { ...form, values: { ...form.values, name: 'Something else' } })), 'Wool beanie');
});
