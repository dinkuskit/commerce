import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildPlugin } from '@emdash-cms/plugin-cli';

import { BETA_SLUG_SUFFIX, effectiveSelector } from '../../scripts/beta-release.mjs';
import {
  BASELINE_BYTES_ENV,
  INTERNAL_TARGET_BYTES,
  REGISTRY_FILE_CEILING_BYTES,
  RESERVE_EXCEPTION_ENV,
} from '../../scripts/repo-contract.mjs';
import { stageRegistryListing } from '../../scripts/stage-registry-listing.mjs';
import { releaseFixtureEnv } from '../helpers/release-env.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = join(root, 'scripts/prepare-emdash-release.mjs');
const manifest = JSON.parse(await readFile(join(root, 'emdash-plugin.jsonc'), 'utf8'));
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
// main is stable or in Changesets pre mode, and the Changesets release PR
// carries a prerelease version. Exercise both release shapes from the same
// prebundle so neither one depends on which branch the suite runs on.
const currentVersion = pkg.version;
const stableVersion = currentVersion.split('-')[0];
const releases = [
  { kind: 'stable', version: stableVersion, slug: manifest.slug },
  { kind: 'beta', version: `${stableVersion}-beta.0`, slug: `${manifest.slug}${BETA_SLUG_SUFFIX}` },
];

const SYNTHETIC_WITHIN_TARGET_BYTES = 120_000;
const SYNTHETIC_RESERVE_BYTES = 124_000;

function syntheticPluginSource(pad) {
  return [
    `const m = ["Manage stock is coming soon and cannot be turned on.", "on-backorder", "checkout/addons/start", "Invalid add-on answer", "${pad}"];`,
    'const h = () => ({ m });',
    'export default {',
    '  routes: {',
    '    admin: { public: false, permission: "plugins:manage", handler: h },',
    '    "product-panel": { public: false, permission: "plugins:manage", handler: h },',
    '    "product-media-panel": { public: false, permission: "plugins:manage", handler: h },',
    '    health: { public: true, methods: ["GET"], handler: h },',
    '  },',
    '};',
    '',
  ].join('\n');
}

function isoDateOffset(days) {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

function makeSyntheticException({ plugin, release, bytes, sha256, overrides = {} }) {
  return {
    plugin,
    release,
    artifact: 'backend.js',
    artifactSha256: sha256,
    extraBytes: bytes - INTERNAL_TARGET_BYTES,
    emergencyCapacityRemainingBytes: REGISTRY_FILE_CEILING_BYTES - bytes,
    merchantBenefit: 'Synthetic release-preparation reserve fixture',
    alternativesTried: ['Trimmed duplicate helpers', 'Measured literal sharing'],
    approvingMaintainer: 'synthetic-maintainer',
    recoveryOwner: 'synthetic-owner',
    recoveryBy: isoDateOffset(14),
    reference: 'synthetic-fixture-only',
    ...overrides,
  };
}

let cachedSyntheticBaseBytes = null;

async function buildSyntheticPrebundle(stagedDir, targetBytes, fillChar = 'x', leadChar = fillChar) {
  const probeDir = await mkdtemp(join(tmpdir(), 'commerce-release-probe-'));
  try {
    if (cachedSyntheticBaseBytes === null) {
      await writeFile(join(stagedDir, 'src/plugin.ts'), syntheticPluginSource(''));
      await buildPlugin({ dir: stagedDir, outDir: probeDir });
      cachedSyntheticBaseBytes = (await readFile(join(probeDir, 'plugin.mjs'))).byteLength;
    }
    const padLen = targetBytes - cachedSyntheticBaseBytes;
    assert.ok(padLen >= 0, `targetBytes ${targetBytes} must be >= synthetic base ${cachedSyntheticBaseBytes}`);
    const pad = padLen === 0 ? '' : `${leadChar}${fillChar.repeat(padLen - 1)}`;
    await writeFile(join(stagedDir, 'src/plugin.ts'), syntheticPluginSource(pad));
    await buildPlugin({ dir: stagedDir, outDir: probeDir });
    const backend = await readFile(join(probeDir, 'plugin.mjs'));
    const shippedManifest = JSON.parse(await readFile(join(probeDir, 'manifest.json'), 'utf8'));
    assert.equal(backend.byteLength, targetBytes, `expected exact synthetic backend size ${targetBytes}, got ${backend.byteLength}`);
    return {
      backend,
      shippedManifest,
      bytes: backend.byteLength,
      sha256: createHash('sha256').update(backend).digest('hex'),
    };
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
}

async function fixture(t, version = currentVersion, { targetBytes = SYNTHETIC_WITHIN_TARGET_BYTES, useActualPrebundle = false } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'commerce-release-test-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stagedDir = join(directory, '.tmp/sandbox-source');
  await mkdir(join(stagedDir, 'src'), { recursive: true });
  await mkdir(join(directory, 'src'));
  // Raw source must never be selected by the release preparation path.
  await writeFile(join(directory, 'src/plugin.ts'), 'throw new Error("raw source selected");\n');
  for (const name of ['package.json', 'emdash-plugin.jsonc']) {
    if (version === currentVersion) {
      await copyFile(join(root, name), join(directory, name));
      await copyFile(join(root, name), join(stagedDir, name));
    } else {
      const value = JSON.parse(await readFile(join(root, name), 'utf8'));
      if (name === 'package.json' || value.version !== undefined) {
        value.version = version;
      }
      const source = `${JSON.stringify(value, null, 2)}\n`;
      await writeFile(join(directory, name), source);
      await writeFile(join(stagedDir, name), source);
    }
  }
  await stageRegistryListing(root, stagedDir);
  let built = null;
  if (useActualPrebundle) {
    await copyFile(join(root, '.tmp/sandbox-source/src/plugin.ts'), join(stagedDir, 'src/plugin.ts'));
  } else {
    built = await buildSyntheticPrebundle(stagedDir, targetBytes);
  }
  const output = join(directory, 'github-output');
  // The slug the release flow hands the helper: the beta listing for a prerelease.
  const selector = effectiveSelector(`${manifest.slug}@${version}`);
  return {
    directory,
    stagedDir,
    output,
    selector,
    built,
    rebuild: (nextBytes, fillChar = 'x', leadChar = fillChar) =>
      buildSyntheticPrebundle(stagedDir, nextBytes, fillChar, leadChar),
    run(value = selector, { extraArgs = [], env = {} } = {}) {
      return execFileSync(process.execPath, [script, value, ...extraArgs], {
        cwd: directory,
        env: releaseFixtureEnv({ currentCheckout: useActualPrebundle, overrides: { ...env, GITHUB_OUTPUT: output } }),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    },
  };
}

test('only the current checkout inherits the repository-relative approval and baseline', () => {
  const parent = { [RESERVE_EXCEPTION_ENV]: '.tmp/current.json', [BASELINE_BYTES_ENV]: '119123' };
  const overrides = { [RESERVE_EXCEPTION_ENV]: 'fixture.json', [BASELINE_BYTES_ENV]: '120000' };
  assert.deepEqual(releaseFixtureEnv({ parent }), {});
  assert.deepEqual(releaseFixtureEnv({ parent, overrides }), overrides);
  assert.deepEqual(releaseFixtureEnv({ parent, currentCheckout: true }), {
    [RESERVE_EXCEPTION_ENV]: join(root, '.tmp/current.json'),
    [BASELINE_BYTES_ENV]: '119123',
  });
});

for (const release of releases) {
  test(`release preparation uses official CLI on a deterministic within-target prebundle and preserves attestation outputs (${release.kind})`, async t => {
    const f = await fixture(t, release.version, { targetBytes: SYNTHETIC_WITHIN_TARGET_BYTES });
    assert.equal(f.selector, `${release.slug}@${release.version}`);
    const output = f.run();
    assert.match(output, /status=within-target/);
    assert.match(output, new RegExp(`plugin=${release.slug} release=${release.version.replaceAll('.', '\\.')} artifact=backend\\.js`));
    assert.match(output, /backend_bytes=120000/);
    assert.match(output, /baseline_name=commerce-pilot-cb3e632b baseline_bytes=122879 delta_bytes=-2879/);
    assert.match(output, /internal_budget_bytes=122880 internal_budget_remaining_bytes=2880/);
    assert.match(output, /registry_ceiling_bytes=131072 registry_capacity_remaining_bytes=11072/);
    assert.match(output, /exception_applied=false/);
    const fields = Object.fromEntries((await readFile(f.output, 'utf8')).trim().split('\n').map(line => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1)];
    }));
    assert.equal(fields['package-slug'], release.slug);
    assert.equal(fields.version, release.version);
    assert.equal(fields['publisher-did'], manifest.publisher);
    assert.equal(fields['plugin-directory'], '.');
    assert.equal(fields['bundle-file'], join(f.directory, '.emdash-release', `${release.slug}-${release.version}.tar.gz`));
    const mediaManifest = JSON.parse(await readFile(join(f.directory, '.emdash-release/emdash-plugin.jsonc'), 'utf8'));
    assert.equal(mediaManifest.slug, release.slug);
    assert.equal(mediaManifest.version, release.version);
    assert.deepEqual(mediaManifest.release.artifacts, manifest.release.artifacts);
    const backend = execFileSync('tar', ['-xOf', fields['bundle-file'], 'backend.js']);
    assert.deepEqual(backend, f.built.backend);
    const bundledManifest = JSON.parse(execFileSync('tar', ['-xOf', fields['bundle-file'], 'manifest.json'], { encoding: 'utf8' }));
    // Only identity fields may differ from the audited prebundle manifest.
    assert.deepEqual(bundledManifest, { ...f.built.shippedManifest, id: release.slug, version: release.version });
  });

  test(`release preparation refuses stale prebundle metadata before emitting outputs (${release.kind})`, async t => {
    const f = await fixture(t, release.version);
    await writeFile(join(f.directory, '.tmp/sandbox-source/emdash-plugin.jsonc'), '{}');
    assert.throws(() => f.run(), /Prebundle metadata is stale/);
    await assert.rejects(readFile(f.output), { code: 'ENOENT' });
  });
}

test('release preparation packs the current checkout prebundle identically to dist/sandbox without clearing active approvals', async t => {
  const f = await fixture(t, currentVersion, { useActualPrebundle: true });
  const currentSelector = effectiveSelector(`${manifest.slug}@${currentVersion}`);
  assert.equal(f.selector, currentSelector);
  const currentSlug = currentSelector.slice(0, currentSelector.lastIndexOf('@'));
  const output = f.run();
  const fields = Object.fromEntries((await readFile(f.output, 'utf8')).trim().split('\n').map(line => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  assert.equal(fields['package-slug'], currentSlug);
  assert.equal(fields.version, currentVersion);
  const backend = execFileSync('tar', ['-xOf', fields['bundle-file'], 'backend.js']);
  const shippedBackend = await readFile(join(root, 'dist/sandbox/plugin.mjs'));
  assert.deepEqual(backend, shippedBackend);
  const expectedStatus = backend.byteLength > INTERNAL_TARGET_BYTES ? 'approved-reserve-exception' : 'within-target';
  assert.match(output, new RegExp(`status=${expectedStatus}`));
  assert.match(output, new RegExp(`exception_applied=${backend.byteLength > INTERNAL_TARGET_BYTES}`));
  const bundledManifest = JSON.parse(execFileSync('tar', ['-xOf', fields['bundle-file'], 'manifest.json'], { encoding: 'utf8' }));
  const shipped = JSON.parse(await readFile(join(root, 'dist/sandbox/manifest.json'), 'utf8'));
  assert.deepEqual(bundledManifest, { ...shipped, id: currentSlug, version: currentVersion });
});

test('release preparation refuses a selector that does not match the package', async t => {
  const f = await fixture(t);
  assert.throws(() => f.run(`${manifest.slug}@9.9.9`), /Release selector must match/);
  await assert.rejects(readFile(f.output), { code: 'ENOENT' });
});

test('release preparation refuses an explicit mismatched plugin manifest version', async t => {
  const f = await fixture(t, `${stableVersion}-beta.0`);
  const mismatched = `${JSON.stringify({ ...manifest, version: '0.0.1' }, null, 2)}\n`;
  await writeFile(join(f.directory, 'emdash-plugin.jsonc'), mismatched);
  await writeFile(join(f.directory, '.tmp/sandbox-source/emdash-plugin.jsonc'), mismatched);
  assert.throws(() => f.run(), /Release selector must match/);
  await assert.rejects(readFile(f.output), { code: 'ENOENT' });
});

test('release preparation refuses a prerelease under the stable slug and a stable version under the beta slug', async t => {
  const [stable, beta] = releases;
  const prerelease = await fixture(t, beta.version);
  assert.throws(() => prerelease.run(`${stable.slug}@${beta.version}`), /Release selector must match/);
  await assert.rejects(readFile(prerelease.output), { code: 'ENOENT' });
  const release = await fixture(t, stable.version);
  assert.throws(() => release.run(`${beta.slug}@${stable.version}`), /Release selector must match/);
  await assert.rejects(readFile(release.output), { code: 'ENOENT' });
});

for (const release of releases) {
  const other = releases.find(candidate => candidate.kind !== release.kind);
  test(`release preparation enforces scoped reserve approvals and hard caps across missing, wrong-selector, valid, expired, mismatched, same-size mutated, boundary, and over-ceiling cases (${release.kind})`, async t => {
    const f = await fixture(t, release.version, { targetBytes: SYNTHETIC_RESERVE_BYTES });
    const measuredA = f.built;
    assert.equal(measuredA.bytes, 124_000);
    assert.equal(f.selector, `${release.slug}@${release.version}`);
    const wrongSelector = `${other.slug}@${release.version}`;

    const validFile = join(f.directory, 'valid-exception.json');
    await writeFile(
      validFile,
      JSON.stringify(makeSyntheticException({
        plugin: release.slug,
        release: release.version,
        bytes: measuredA.bytes,
        sha256: measuredA.sha256,
      })),
    );

    // 1. Missing approval fails before emitting outputs
    assert.throws(() => f.run(), /exceeds internal target of 122880 bytes/);
    await assert.rejects(readFile(f.output), { code: 'ENOENT' });

    // 2. Wrong selector fails even when a valid approval is supplied
    assert.throws(
      () => f.run(wrongSelector, { env: { [RESERVE_EXCEPTION_ENV]: validFile } }),
      /Release selector must match/,
    );
    await assert.rejects(readFile(f.output), { code: 'ENOENT' });

    // 3. Expired approval (real wall-clock time) fails before emitting outputs
    const expiredFile = join(f.directory, 'expired-exception.json');
    await writeFile(
      expiredFile,
      JSON.stringify(makeSyntheticException({
        plugin: release.slug,
        release: release.version,
        bytes: measuredA.bytes,
        sha256: measuredA.sha256,
        overrides: { recoveryBy: isoDateOffset(-1) },
      })),
    );
    assert.throws(() => f.run(f.selector, { env: { [RESERVE_EXCEPTION_ENV]: expiredFile } }), /expired on/);
    await assert.rejects(readFile(f.output), { code: 'ENOENT' });

    // 4. Mismatched plugin and mismatched release approvals fail before emitting outputs
    const wrongPluginFile = join(f.directory, 'wrong-plugin-exception.json');
    await writeFile(
      wrongPluginFile,
      JSON.stringify(makeSyntheticException({
        plugin: other.slug,
        release: release.version,
        bytes: measuredA.bytes,
        sha256: measuredA.sha256,
      })),
    );
    assert.throws(
      () => f.run(f.selector, { env: { [RESERVE_EXCEPTION_ENV]: wrongPluginFile } }),
      new RegExp(`plugin "${other.slug}" does not match "${release.slug}"`),
    );
    await assert.rejects(readFile(f.output), { code: 'ENOENT' });

    const wrongReleaseFile = join(f.directory, 'wrong-release-exception.json');
    await writeFile(
      wrongReleaseFile,
      JSON.stringify(makeSyntheticException({
        plugin: release.slug,
        release: '0.0.1',
        bytes: measuredA.bytes,
        sha256: measuredA.sha256,
      })),
    );
    assert.throws(
      () => f.run(f.selector, { env: { [RESERVE_EXCEPTION_ENV]: wrongReleaseFile } }),
      /release "0\.0\.1" does not match/,
    );
    await assert.rejects(readFile(f.output), { code: 'ENOENT' });

    // 5. Valid unexpired exact-artifact approval succeeds via COMMERCE_RESERVE_EXCEPTION_FILE
    const envPass = f.run(f.selector, { env: { [RESERVE_EXCEPTION_ENV]: validFile } });
    assert.match(envPass, /status=approved-reserve-exception/);
    assert.match(envPass, new RegExp(`plugin=${release.slug} release=${release.version.replaceAll('.', '\\.')} artifact=backend\\.js`));
    assert.match(envPass, /exception_applied=true/);
    assert.match(envPass, /backend_bytes=124000/);
    assert.match(envPass, /internal_budget_remaining_bytes=-1120/);
    assert.match(envPass, /registry_capacity_remaining_bytes=7072/);
    assert.match(envPass, /baseline_name=commerce-pilot-cb3e632b baseline_bytes=122879 delta_bytes=\+1121/);
    assert.match(envPass, new RegExp(`backend_sha256=${measuredA.sha256}`));
    const fields = Object.fromEntries((await readFile(f.output, 'utf8')).trim().split('\n').map(line => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1)];
    }));
    const preparedBackend = execFileSync('tar', ['-xOf', fields['bundle-file'], 'backend.js']);
    const preparedManifest = JSON.parse(execFileSync('tar', ['-xOf', fields['bundle-file'], 'manifest.json'], { encoding: 'utf8' }));
    assert.equal(preparedManifest.id, release.slug);
    assert.equal(preparedManifest.version, release.version);
    assert.equal(preparedBackend.byteLength, 124_000);
    assert.equal(createHash('sha256').update(preparedBackend).digest('hex'), measuredA.sha256);

    // 6. Same valid approval also succeeds via explicit --exception flag
    await rm(f.output, { force: true });
    const cliPass = f.run(f.selector, { extraArgs: ['--exception', validFile] });
    assert.match(cliPass, /status=approved-reserve-exception/);
    assert.match(cliPass, /exception_applied=true/);

    // 7. Changed bytes at the EXACT SAME SIZE (124,000 B) invalidates the approval (fresh review required)
    await rm(f.output, { force: true });
    const measuredB = await f.rebuild(SYNTHETIC_RESERVE_BYTES, 'x', 'y');
    assert.equal(measuredB.bytes, measuredA.bytes, 'mutated synthetic build must keep exact 124000 byte length');
    assert.notEqual(measuredB.sha256, measuredA.sha256, 'mutated synthetic build must change SHA-256');
    assert.throws(
      () => f.run(f.selector, { env: { [RESERVE_EXCEPTION_ENV]: validFile } }),
      /fresh review required/,
    );
    await assert.rejects(readFile(f.output), { code: 'ENOENT' });

    // 8. Exact upstream EmDash boundary (131,072 B) fails without approval and passes with exact scoped approval
    const measuredCeiling = await f.rebuild(REGISTRY_FILE_CEILING_BYTES, 'c');
    assert.throws(() => f.run(), /exceeds internal target of 122880 bytes/);
    const ceilingFile = join(f.directory, 'ceiling-exception.json');
    await writeFile(
      ceilingFile,
      JSON.stringify(makeSyntheticException({
        plugin: release.slug,
        release: release.version,
        bytes: measuredCeiling.bytes,
        sha256: measuredCeiling.sha256,
      })),
    );
    const ceilingPass = f.run(f.selector, { env: { [RESERVE_EXCEPTION_ENV]: ceilingFile } });
    assert.match(ceilingPass, /status=approved-reserve-exception/);
    assert.match(ceilingPass, /backend_bytes=131072/);
    assert.match(ceilingPass, /registry_capacity_remaining_bytes=0/);

    // 9. Hard upstream EmDash cap (131,073 B) is rejected even with an approval matching its SHA-256
    await rm(f.output, { force: true });
    const measuredOver = await f.rebuild(REGISTRY_FILE_CEILING_BYTES + 1, 'z');
    assert.equal(measuredOver.bytes, REGISTRY_FILE_CEILING_BYTES + 1);
    const overCeilingFile = join(f.directory, 'over-ceiling-exception.json');
    await writeFile(
      overCeilingFile,
      JSON.stringify(makeSyntheticException({
        plugin: release.slug,
        release: release.version,
        bytes: measuredOver.bytes,
        sha256: measuredOver.sha256,
        overrides: { emergencyCapacityRemainingBytes: 0 },
      })),
    );
    assert.throws(
      () => f.run(f.selector, { env: { [RESERVE_EXCEPTION_ENV]: overCeilingFile } }),
      /131,?072|128\s*KiB|exceeds/i,
    );
    await assert.rejects(readFile(f.output), { code: 'ENOENT' });
  });
}
