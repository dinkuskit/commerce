import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { REGISTRY_BUILD } from '../dist/shared/registry-build.js';
import {
  INTERNAL_TARGET_BYTES,
  REGISTRY_FILE_CEILING_BYTES,
  evaluateArtifactBudget,
  releaseBudget,
} from '../scripts/repo-contract.mjs';

// Code only an Inventory provider makes reachable: a managed item's stock read,
// Pack's ticket command and the stock reservation hand-off.
const INVENTORY_ONLY = ['readSkuStock', 'stock.pack_all', 'reserveTicketIds', 'allowBackorders'];
// Commerce's own coupon code is gone from both builds: coupons are a plugin in the store (commerce-addons-door-20261124).
const COUPON_GONE = ['Coupon owner unavailable', 'Coupon allocation is not conserved', 'payment pricing coupon', 'CouponRecordValidationError',
  'COUPON_UNAVAILABLE', 'couponCode', 'Invalid cart coupon'];

test('the library build keeps every Manage stock path and no coupon code', async () => {
  assert.equal(REGISTRY_BUILD, false);
  const library = await Promise.all([
    'dist/features/storefront-availability/resolve.js', 'dist/features/orders/pack.js', 'dist/features/checkout/orchestrate.js',
    'dist/features/checkout/pricing.js', 'dist/features/checkout/guest.js',
  ].map(file => readFile(new URL('../' + file, import.meta.url), 'utf8')));
  for (const marker of INVENTORY_ONLY) assert.ok(library.some(code => code.includes(marker)), marker);
  for (const marker of COUPON_GONE) assert.ok(!library.some(code => code.includes(marker)), marker);
});

test('the Registry build drops the Manage stock, stock reservation and Pack paths it cannot reach, and has no coupon code', async () => {
  const backend = await readFile(new URL('../dist/sandbox/plugin.mjs', import.meta.url), 'utf8');
  for (const marker of [...INVENTORY_ONLY, ...COUPON_GONE]) assert.ok(!backend.includes(marker), marker);
  // What stays: the v1 refusal clerks see, the unmanaged stock status choices, and the add-ons door.
  assert.ok(backend.includes('Manage stock is coming soon and cannot be turned on.'));
  assert.ok(backend.includes('on-backorder'));
  assert.ok(backend.includes('checkout/addons/start'));
  assert.ok(backend.includes('Invalid add-on answer'));
});

// Hosted addresses (never the "dinkuskit.commerce." schema names), a way to call one, and what Connect and the relay left behind.
const HOSTED = /dinkuskit\.com(?!merce)|\.http\b|store-passes|store-connection|store-proof|dk_store_|checkout\/wakes|Bearer |Create shipping label|Ship, when connected/;

test('the released plugin asks for no network access, names no hosted service, and stays under the release budget', async () => {
  // .tmp/registry-bundle is what scripts/check-registry-bundle.mjs unpacked from the real release archive.
  const read = file => readFile(new URL('../' + file, import.meta.url), 'utf8');
  for (const [manifestFile, backendFile] of [['dist/sandbox/manifest.json', 'dist/sandbox/plugin.mjs'],
    ['.tmp/registry-bundle/extracted/manifest.json', '.tmp/registry-bundle/extracted/backend.js']]) {
    const manifest = JSON.parse(await read(manifestFile)), backend = await read(backendFile);
    assert.deepEqual([...manifest.capabilities].sort(), ['content:read', 'hooks.content-policy:register', 'hooks.email-events:register', 'media:read'], manifestFile);
    assert.deepEqual(manifest.allowedHosts ?? [], [], manifestFile);
    assert.doesNotMatch(JSON.stringify(manifest), /network:|payments\.dinkuskit|ship\.dinkuskit|store-proof|plugin:uninstall|checkout_readiness/, manifestFile);
    assert.deepEqual(Object.entries(manifest.admin.settingsSchema).map(([key, setting]) => [key, setting.type]), [['host_proof_key', 'secret']]);
    assert.equal(HOSTED.test(backend), false, backendFile);
    assert.ok(Buffer.byteLength(backend) <= releaseBudget, backendFile);
  }
  // The release build cuts long strings into shared pieces, so the same is checked before it does.
  const bundled = await read('.tmp/sandbox-source/bundled/plugin.js');
  assert.equal(HOSTED.exec(bundled)?.[0], undefined);
  assert.deepEqual([...new Set(bundled.match(/https?:\/\/[\w.-]+/g))].filter(url => !url.endsWith('.invalid')), []);

  // Packaged backend.js matches dist/sandbox/plugin.mjs and stays within the internal target with no exception granted.
  const workerBuf = await readFile(new URL('../dist/sandbox/plugin.mjs', import.meta.url));
  const packagedBuf = await readFile(new URL('../.tmp/registry-bundle/extracted/backend.js', import.meta.url));
  const packagedManifest = JSON.parse(await read('.tmp/registry-bundle/extracted/manifest.json'));
  assert.deepEqual(packagedBuf, workerBuf);
  const evaluation = evaluateArtifactBudget({
    artifact: 'backend.js',
    bytes: packagedBuf.byteLength,
    sha256: createHash('sha256').update(packagedBuf).digest('hex'),
    plugin: packagedManifest.id,
    release: packagedManifest.version,
  });
  assert.equal(evaluation.ok, true, evaluation.errors.join('; '));
  assert.equal(evaluation.status, 'within-target');
  assert.equal(evaluation.exceptionApplied, false);
  assert.equal(evaluation.internalBudgetRemainingBytes, INTERNAL_TARGET_BYTES - packagedBuf.byteLength);
  assert.equal(evaluation.registryCapacityRemainingBytes, REGISTRY_FILE_CEILING_BYTES - packagedBuf.byteLength);
});

test('the checkout benchmark verifier exercises current checkout and reports both margins against packaged backend.js', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const output = execFileSync(process.execPath, ['scripts/bench-checkout-experience.mjs', '--verify'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(output, /BENCH_VERIFY=PASS/);
  assert.match(output, /worker_artifact=dist\/sandbox\/plugin\.mjs worker_bytes=\d+/);
  assert.match(output, /packaged_artifact=\.tmp\/registry-bundle\/extracted\/backend\.js backend_bytes=\d+/);
  assert.match(output, /internal_budget_bytes=122880 internal_budget_remaining_bytes=\d+/);
  assert.match(output, /registry_ceiling_bytes=131072 registry_capacity_remaining_bytes=\d+/);
});
