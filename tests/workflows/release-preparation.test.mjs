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
  INTERNAL_TARGET_BYTES,
  REGISTRY_FILE_CEILING_BYTES,
  RESERVE_EXCEPTION_ENV,
} from '../../scripts/repo-contract.mjs';
import { stageRegistryListing } from '../../scripts/stage-registry-listing.mjs';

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

async function measureStagedBackend(stagedDir) {
  const probeDir = await mkdtemp(join(tmpdir(), 'commerce-release-probe-'));
  try {
    await buildPlugin({ dir: stagedDir, outDir: probeDir });
    const bytesBuf = await readFile(join(probeDir, 'plugin.mjs'));
    return {
      bytes: bytesBuf.byteLength,
      sha256: createHash('sha256').update(bytesBuf).digest('hex'),
    };
  } finally {
    await rm(probeDir, { recursive: true, force: true });
  }
}

async function fixture(t, version = currentVersion) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'commerce-release-test-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, '.tmp/sandbox-source/src'), { recursive: true });
  await mkdir(join(directory, 'src'));
  // Raw source must never be selected by the release preparation path.
  await writeFile(join(directory, 'src/plugin.ts'), 'throw new Error("raw source selected");\n');
  for (const name of ['package.json', 'emdash-plugin.jsonc']) {
    if (name === 'emdash-plugin.jsonc' || version === currentVersion) {
      await copyFile(join(root, name), join(directory, name));
      await copyFile(join(root, '.tmp/sandbox-source', name), join(directory, '.tmp/sandbox-source', name));
    } else {
      const value = JSON.parse(await readFile(join(root, '.tmp/sandbox-source', name), 'utf8'));
      value.version = version;
      const source = `${JSON.stringify(value, null, 2)}\n`;
      await writeFile(join(directory, name), source);
      await writeFile(join(directory, '.tmp/sandbox-source', name), source);
    }
  }
  await copyFile(join(root, '.tmp/sandbox-source/src/plugin.ts'), join(directory, '.tmp/sandbox-source/src/plugin.ts'));
  await stageRegistryListing(join(root, '.tmp/sandbox-source'), join(directory, '.tmp/sandbox-source'));
  const output = join(directory, 'github-output');
  // The slug the release flow hands the helper: the beta listing for a prerelease.
  const selector = effectiveSelector(`${manifest.slug}@${version}`);
  return {
    directory,
    output,
    selector,
    run(value = selector, { extraArgs = [], env = {} } = {}) {
      const runEnv = { ...process.env, GITHUB_OUTPUT: output, ...env };
      if (!(RESERVE_EXCEPTION_ENV in env)) delete runEnv[RESERVE_EXCEPTION_ENV];
      return execFileSync(process.execPath, [script, value, ...extraArgs], {
        cwd: directory,
        env: runEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    },
  };
}

for (const release of releases) {
  test(`release preparation uses official CLI on the prebundle and preserves attestation outputs (${release.kind})`, async t => {
    const f = await fixture(t, release.version);
    assert.equal(f.selector, `${release.slug}@${release.version}`);
    const output = f.run();
    assert.match(output, /status=within-target/);
    assert.match(output, /artifact=backend\.js/);
    assert.match(output, /baseline_name=commerce-pilot-cb3e632b baseline_bytes=122879 delta_bytes=[+-]\d+/);
    assert.match(output, /internal_budget_remaining_bytes=\d+/);
    assert.match(output, /registry_capacity_remaining_bytes=\d+/);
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
    assert.deepEqual(backend, await readFile(join(root, 'dist/sandbox/plugin.mjs')));
    const bundledManifest = JSON.parse(execFileSync('tar', ['-xOf', fields['bundle-file'], 'manifest.json'], { encoding: 'utf8' }));
    const shipped = JSON.parse(await readFile(join(root, 'dist/sandbox/manifest.json'), 'utf8'));
    // Only identity fields may differ from the audited prebundle manifest.
    assert.deepEqual(bundledManifest, { ...shipped, id: release.slug, version: release.version });
  });

  test(`release preparation refuses stale prebundle metadata before emitting outputs (${release.kind})`, async t => {
    const f = await fixture(t, release.version);
    await writeFile(join(f.directory, '.tmp/sandbox-source/emdash-plugin.jsonc'), '{}');
    assert.throws(() => f.run(), /Prebundle metadata is stale/);
    await assert.rejects(readFile(f.output), { code: 'ENOENT' });
  });
}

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

test('release preparation enforces scoped reserve approvals across missing, valid, expired, mismatched, same-size mutated, and over-ceiling cases', async t => {
  const [stable, beta] = releases;
  const f = await fixture(t, stable.version);
  const pluginPath = join(f.directory, '.tmp/sandbox-source/src/plugin.ts');
  const original = await readFile(pluginPath, 'utf8');
  // Append non-tree-shaken synthetic padding so the packaged backend.js sits in (122,880 B, 131,072 B].
  const paddingA = `globalThis.__commerceSyntheticPad = "${'x'.repeat(2_000)}";\n`;
  await writeFile(pluginPath, `${original}\n${paddingA}`);
  const measuredA = await measureStagedBackend(join(f.directory, '.tmp/sandbox-source'));
  assert.ok(
    measuredA.bytes > INTERNAL_TARGET_BYTES && measuredA.bytes <= REGISTRY_FILE_CEILING_BYTES,
    `expected padded backend in reserve range, got ${measuredA.bytes}`,
  );

  // 1. Missing approval fails before emitting outputs
  assert.throws(() => f.run(), /exceeds internal target of 122880 bytes/);
  await assert.rejects(readFile(f.output), { code: 'ENOENT' });

  // 2. Expired approval (real wall-clock time) fails before emitting outputs
  const expiredFile = join(f.directory, 'expired-exception.json');
  await writeFile(
    expiredFile,
    JSON.stringify(makeSyntheticException({
      plugin: stable.slug,
      release: stable.version,
      bytes: measuredA.bytes,
      sha256: measuredA.sha256,
      overrides: { recoveryBy: isoDateOffset(-1) },
    })),
  );
  assert.throws(() => f.run(f.selector, { env: { [RESERVE_EXCEPTION_ENV]: expiredFile } }), /expired on/);
  await assert.rejects(readFile(f.output), { code: 'ENOENT' });

  // 3. Mismatched plugin/release approval fails before emitting outputs
  const wrongPluginFile = join(f.directory, 'wrong-plugin-exception.json');
  await writeFile(
    wrongPluginFile,
    JSON.stringify(makeSyntheticException({
      plugin: beta.slug,
      release: stable.version,
      bytes: measuredA.bytes,
      sha256: measuredA.sha256,
    })),
  );
  assert.throws(
    () => f.run(f.selector, { env: { [RESERVE_EXCEPTION_ENV]: wrongPluginFile } }),
    /plugin "dinkus-commerce-beta" does not match "dinkus-commerce"/,
  );
  await assert.rejects(readFile(f.output), { code: 'ENOENT' });

  // 4. Valid unexpired exact-artifact approval succeeds via COMMERCE_RESERVE_EXCEPTION_FILE
  const validFile = join(f.directory, 'valid-exception.json');
  await writeFile(
    validFile,
    JSON.stringify(makeSyntheticException({
      plugin: stable.slug,
      release: stable.version,
      bytes: measuredA.bytes,
      sha256: measuredA.sha256,
    })),
  );
  const envPass = f.run(f.selector, { env: { [RESERVE_EXCEPTION_ENV]: validFile } });
  assert.match(envPass, /status=approved-reserve-exception/);
  assert.match(envPass, /exception_applied=true/);
  assert.match(envPass, new RegExp(`backend_bytes=${measuredA.bytes}`));
  assert.match(envPass, new RegExp(`internal_budget_remaining_bytes=${INTERNAL_TARGET_BYTES - measuredA.bytes}`));
  assert.match(envPass, new RegExp(`registry_capacity_remaining_bytes=${REGISTRY_FILE_CEILING_BYTES - measuredA.bytes}`));
  assert.match(envPass, /baseline_name=commerce-pilot-cb3e632b baseline_bytes=122879 delta_bytes=\+\d+/);
  assert.match(envPass, new RegExp(`backend_sha256=${measuredA.sha256}`));
  const fields = Object.fromEntries((await readFile(f.output, 'utf8')).trim().split('\n').map(line => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  const preparedBackend = execFileSync('tar', ['-xOf', fields['bundle-file'], 'backend.js']);
  assert.equal(preparedBackend.byteLength, measuredA.bytes);
  assert.equal(createHash('sha256').update(preparedBackend).digest('hex'), measuredA.sha256);

  // 5. Same valid approval also succeeds via explicit --exception flag
  await rm(f.output, { force: true });
  const cliPass = f.run(f.selector, { extraArgs: ['--exception', validFile] });
  assert.match(cliPass, /status=approved-reserve-exception/);
  assert.match(cliPass, /exception_applied=true/);

  // 6. Changed bytes at the EXACT SAME SIZE invalidates the approval (fresh review required)
  await rm(f.output, { force: true });
  const paddingB = `globalThis.__commerceSyntheticPad = "y${'x'.repeat(1_999)}";\n`;
  await writeFile(pluginPath, `${original}\n${paddingB}`);
  const measuredB = await measureStagedBackend(join(f.directory, '.tmp/sandbox-source'));
  assert.equal(measuredB.bytes, measuredA.bytes, 'mutated synthetic build must keep the exact same byte length');
  assert.notEqual(measuredB.sha256, measuredA.sha256, 'mutated synthetic build must change SHA-256');
  assert.throws(
    () => f.run(f.selector, { env: { [RESERVE_EXCEPTION_ENV]: validFile } }),
    /fresh review required/,
  );
  await assert.rejects(readFile(f.output), { code: 'ENOENT' });

  // 7. Over upstream EmDash 131,072 B ceiling is rejected even with an approval matching its SHA-256
  const paddingOverCeiling = `globalThis.__commerceSyntheticPad = "${'z'.repeat(9_000)}";\n`;
  await writeFile(pluginPath, `${original}\n${paddingOverCeiling}`);
  const measuredOver = await measureStagedBackend(join(f.directory, '.tmp/sandbox-source'));
  assert.ok(measuredOver.bytes > REGISTRY_FILE_CEILING_BYTES, `expected > 131072 B, got ${measuredOver.bytes}`);
  const overCeilingFile = join(f.directory, 'over-ceiling-exception.json');
  await writeFile(
    overCeilingFile,
    JSON.stringify(makeSyntheticException({
      plugin: stable.slug,
      release: stable.version,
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
