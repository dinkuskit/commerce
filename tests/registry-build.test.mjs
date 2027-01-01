import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REGISTRY_BUILD } from '../dist/shared/registry-build.js';
import {
  INTERNAL_TARGET_BYTES,
  REGISTRY_FILE_CEILING_BYTES,
  findForbiddenRegistryCode,
  findForbiddenSandboxImports,
  inspectExtractedRegistryArtifact,
  inspectRegistryTarball,
  workerBudget,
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
  const backend = await readFile(resolve('dist/sandbox/plugin.mjs'), 'utf8');
  for (const marker of [...INVENTORY_ONLY, ...COUPON_GONE]) assert.ok(!backend.includes(marker), marker);
  // What stays: the v1 refusal clerks see, the unmanaged stock status choices, and the add-ons door.
  assert.ok(backend.includes('Manage stock is coming soon and cannot be turned on.'));
  assert.ok(backend.includes('on-backorder'));
  assert.ok(backend.includes('checkout/addons/start'));
  assert.ok(backend.includes('Invalid add-on answer'));
});

// Hosted addresses (never the "dinkuskit.commerce." schema names), a way to call one, and what Connect and the relay left behind.
const HOSTED = /dinkuskit\.com(?!merce)|\.http\b|store-passes|store-connection|store-proof|dk_store_|checkout\/wakes|Bearer |Create shipping label|Ship, when connected/;

test('the released plugin asks for no network access, names no hosted service, and satisfies the packaged backend budget', async () => {
  // .tmp/registry-bundle is what scripts/check-registry-bundle.mjs unpacked from the real release archive.
  const read = file => readFile(resolve(file), 'utf8');
  for (const [manifestFile, backendFile] of [['dist/sandbox/manifest.json', 'dist/sandbox/plugin.mjs'],
    ['.tmp/registry-bundle/extracted/manifest.json', '.tmp/registry-bundle/extracted/backend.js']]) {
    const manifest = JSON.parse(await read(manifestFile)), backend = await read(backendFile);
    assert.deepEqual([...manifest.capabilities].sort(), ['content:read', 'hooks.content-policy:register', 'hooks.email-events:register', 'media:read'], manifestFile);
    assert.deepEqual(manifest.allowedHosts ?? [], [], manifestFile);
    assert.doesNotMatch(JSON.stringify(manifest), /network:|payments\.dinkuskit|ship\.dinkuskit|store-proof|plugin:uninstall|checkout_readiness/, manifestFile);
    assert.deepEqual(Object.entries(manifest.admin.settingsSchema).map(([key, setting]) => [key, setting.type]), [['catalog_price_key', 'secret'], ['host_proof_key', 'secret']]);
    assert.equal(HOSTED.test(backend), false, backendFile);
    assert.ok(Buffer.byteLength(backend) <= workerBudget, backendFile);
  }
  // The release build cuts long strings into shared pieces, so the same is checked before it does.
  const bundled = await read('.tmp/sandbox-source/bundled/plugin.js');
  assert.equal(HOSTED.exec(bundled)?.[0], undefined);
  assert.deepEqual([...new Set(bundled.match(/https?:\/\/[\w.-]+/g))].filter(url => !url.endsWith('.invalid')), []);

  // Packaged backend.js matches dist/sandbox/plugin.mjs and satisfies the shared budget check
  // (strictly <= 122,880 B by default, or an unexpired exact-artifact scoped approval via COMMERCE_RESERVE_EXCEPTION_FILE).
  const workerBuf = await readFile(resolve('dist/sandbox/plugin.mjs'));
  const packagedBuf = await readFile(resolve('.tmp/registry-bundle/extracted/backend.js'));
  assert.deepEqual(packagedBuf, workerBuf);

  const artifacts = await inspectExtractedRegistryArtifact({ root: process.cwd() });
  const { evaluation } = artifacts;
  assert.equal(evaluation.ok, true, evaluation.errors.join('; '));
  if (!artifacts.exceptionPath) {
    assert.equal(evaluation.status, 'within-target');
    assert.equal(evaluation.exceptionApplied, false);
    assert.ok(packagedBuf.byteLength <= INTERNAL_TARGET_BYTES);
  } else {
    const overTarget = packagedBuf.byteLength > INTERNAL_TARGET_BYTES;
    assert.equal(evaluation.status, overTarget ? 'approved-reserve-exception' : 'within-target');
    assert.equal(evaluation.exceptionApplied, overTarget);
  }
  assert.equal(evaluation.internalBudgetRemainingBytes, INTERNAL_TARGET_BYTES - packagedBuf.byteLength);
  assert.equal(evaluation.registryCapacityRemainingBytes, REGISTRY_FILE_CEILING_BYTES - packagedBuf.byteLength);
  assert.equal(evaluation.deltaBytes, packagedBuf.byteLength - artifacts.baseline.bytes);
});

test('the checkout benchmark verifier exercises current checkout and reports signed delta and both margins against packaged backend.js', () => {
  const benchScript = fileURLToPath(new URL('../scripts/bench-checkout-experience.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [benchScript, '--verify'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(output, /BENCH_VERIFY=PASS/);
  assert.match(output, /status=(within-target|approved-reserve-exception)/);
  assert.match(output, /worker_artifact=dist\/sandbox\/plugin\.mjs worker_bytes=\d+/);
  assert.match(output, /packaged_artifact=\.tmp\/registry-bundle\/extracted\/backend\.js backend_bytes=\d+/);
  assert.match(output, /baseline_name=(commerce-pilot-cb3e632b|override) baseline_backend_bytes=\d+ delta_backend_bytes=[+-]\d+/);
  assert.match(output, /internal_budget_bytes=122880 internal_budget_remaining_bytes=-?\d+/);
  assert.match(output, /registry_ceiling_bytes=131072 registry_capacity_remaining_bytes=\d+/);
  assert.match(output, /exception_applied=(true|false)/);
});

// Sandboxed Registry plugins are Block Kit JSON only: React and Kumo belong to trusted native admin entries.
test('React and Kumo never reach the packaged backend or the sandbox source graph', async t => {
  for (const code of ['import{jsx as e}from"react/jsx-runtime";', 'export{Button}from"@cloudflare/kumo";', 'import("react-dom/client")',
    'const e=Symbol.for("react.transitional.element");', 'e.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE']) {
    assert.notDeepEqual(findForbiddenRegistryCode(code), [], code);
  }
  assert.deepEqual(findForbiddenRegistryCode(await readFile(resolve('.tmp/registry-bundle/extracted/backend.js'), 'utf8')), []);
  // Other tests here also run against disposable release roots; the source graph is always this checkout's.
  assert.deepEqual(await findForbiddenSandboxImports('src/plugin.ts', fileURLToPath(new URL('..', import.meta.url))), []);

  const root = await mkdtemp(join(tmpdir(), 'commerce-registry-react-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'backend.js'), 'import{jsx as e}from"react/jsx-runtime";export default{};');
  execFileSync('tar', ['-cf', join(root, 'bundle.tar'), '-C', root, 'backend.js']);
  const { report } = await inspectRegistryTarball(join(root, 'bundle.tar'));
  assert.equal(report.ok, false);
  assert.ok(report.errors.includes('Registry backend.js must not contain React or Kumo (Block Kit only): from"react/jsx-runtime"'));

  const sandbox = async (files) => {
    for (const [name, source] of Object.entries(files)) await writeFile(join(root, 'src', name), source);
    return findForbiddenSandboxImports('src/plugin.ts', root);
  };
  assert.deepEqual(await sandbox({ 'plugin.ts': 'import { routes } from "./routes.ts";\nexport default { routes };', 'routes.ts': 'import "emdash";\nexport const routes = {};' }), []);
  assert.deepEqual(await sandbox({ 'routes.ts': 'import { createRoot } from "react-dom/client";\nexport const routes = { createRoot };' }),
    ['src/routes.ts imports react-dom/client']);
  assert.deepEqual(await sandbox({ 'routes.ts': 'export const routes = { kumo: () => import("@cloudflare/kumo") };' }),
    ['src/routes.ts imports @cloudflare/kumo']);
  assert.deepEqual(await sandbox({ 'routes.ts': 'export { routes } from "./view.tsx";', 'view.tsx': 'export const routes = { view: <div /> };' }),
    ['src/view.tsx is JSX in the sandbox source graph']);
});
