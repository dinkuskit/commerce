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

test('a new product is named from its saved page, and an untitled page is refused', async (t) => {
  const shop = await store(t);
  const untitled = await shop.page({ title: '' });
  const refused = await shop.panel(untitled, sell('NONE'));
  assert.deepEqual(refused.toast, { type: 'error', message: 'Save the page with a title before saving the product.' });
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
