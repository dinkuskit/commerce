import { execFileSync } from 'node:child_process';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';

import { BETA_SLUG_SUFFIX, betaManifest, isPrereleaseVersion } from './beta-release.mjs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatRegistryBundleSummary,
  inspectRegistryTarball,
  loadReserveExceptionInput,
  parseSharedBundleFlags,
  resolveBundleBaseline,
} from './repo-contract.mjs';
import { stageRegistryListing } from './stage-registry-listing.mjs';

// Keep official release preparation, but give it Commerce's already audited
// prebundle. A directory inside this Git checkout would be rediscovered from
// the repository root and collide with the raw-source manifest.
const root = process.cwd();
const { baselineBytes, exceptionPath, rest } = parseSharedBundleFlags(process.argv.slice(2));
if (rest.length > 1) {
  throw new Error(`Unexpected release preparation arguments: ${rest.slice(1).join(' ')}`);
}
const selector = rest[0];
const baseline = resolveBundleBaseline(baselineBytes);
const { exception } = await loadReserveExceptionInput({ exceptionPath, cwd: root });
const manifestSource = await readFile(resolve(root, 'emdash-plugin.jsonc'), 'utf8');
const packageSource = await readFile(resolve(root, 'package.json'), 'utf8');
const manifest = JSON.parse(manifestSource);
const pkg = JSON.parse(packageSource);
const selectorAt = selector?.lastIndexOf('@') ?? -1;
const selectorSlug = selectorAt > 0 ? selector.slice(0, selectorAt) : '';
const selectorVersion = selectorAt > 0 ? selector.slice(selectorAt + 1) : '';
// Prereleases publish under the beta slug and stable versions under the
// real slug; any other pairing is refused so a beta can never become
// the stable package's latest version.
const beta = selectorSlug === `${manifest.slug}${BETA_SLUG_SUFFIX}`;
const effectiveVersion = pkg.version;
if (
  typeof effectiveVersion !== 'string' ||
  !effectiveVersion ||
  (manifest.version !== undefined && pkg.version !== manifest.version) ||
  selectorVersion !== effectiveVersion ||
  (!beta && selectorSlug !== manifest.slug) ||
  beta !== isPrereleaseVersion(effectiveVersion)
) {
  throw new Error('Release selector must match the package and plugin version (prereleases use the beta slug)');
}
const effectiveManifest = beta ? betaManifest(manifest) : manifest;
const mediaManifest = { ...effectiveManifest, version: effectiveVersion };
const staged = resolve(root, '.tmp/sandbox-source');
if (await readFile(join(staged, 'emdash-plugin.jsonc'), 'utf8') !== manifestSource ||
    await readFile(join(staged, 'package.json'), 'utf8') !== packageSource) {
  throw new Error('Prebundle metadata is stale; run npm run build before release preparation');
}

// The CLI matches the entry path against the bundler's canonical module ID
// before stripping build-only MCP schemas. A symlinked temp root (e.g. on
// macOS) must not turn that transform off for the release tarball.
const directory = await mkdtemp(join(await realpath(tmpdir()), 'commerce-release-'));
try {
  await mkdir(join(directory, 'src'));
  for (const name of ['package.json', 'emdash-plugin.jsonc', 'src/plugin.ts']) {
    if (beta && name === 'emdash-plugin.jsonc') {
      await writeFile(join(directory, name), `${JSON.stringify(effectiveManifest, null, 2)}\n`);
    } else {
      await copyFile(join(staged, name), join(directory, name));
    }
  }
  await stageRegistryListing(staged, directory);
  const receipt = join(directory, 'github-output');
  const cli = fileURLToPath(new URL('../node_modules/@emdash-cms/plugin-cli/dist/index.mjs', import.meta.url));
  execFileSync(process.execPath, [cli, 'release', 'prepare', selector, '--dir', directory, '--out-dir', '.emdash-release'], {
    cwd: directory,
    env: { ...process.env, GITHUB_OUTPUT: receipt },
    stdio: 'inherit',
  });
  const fields = Object.fromEntries((await readFile(receipt, 'utf8')).trim().split('\n').map(line => {
    const separator = line.indexOf('=');
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
  const bundle = `.emdash-release/${effectiveManifest.slug}-${effectiveVersion}.tar.gz`;
  if (fields['package-slug'] !== effectiveManifest.slug || fields.version !== effectiveVersion ||
      fields['publisher-did'] !== manifest.publisher || fields['plugin-directory'] !== '.' ||
      fields['bundle-file'] !== bundle) {
    throw new Error('Official release preparation returned unexpected metadata');
  }
  const preparedTarball = join(directory, bundle);
  const { report } = await inspectRegistryTarball(preparedTarball, {
    plugin: effectiveManifest.slug,
    release: effectiveVersion,
    baselineBytes: baseline.bytes,
    baselineName: baseline.name,
    baselineCommit: baseline.commit,
    exception,
  });
  if (!report.ok) {
    throw new Error(`Prepared Registry bundle failed budget validation:\n${report.errors.join('\n')}`);
  }
  const output = resolve(root, '.emdash-release', basename(bundle));
  await mkdir(resolve(root, '.emdash-release'), { recursive: true });
  await copyFile(preparedTarball, output);
  await writeFile(resolve(root, '.emdash-release/emdash-plugin.jsonc'), `${JSON.stringify(mediaManifest, null, 2)}\n`);
  fields['bundle-file'] = output;
  if (Object.values(fields).some(value => /[\r\n]/.test(value))) throw new Error('Invalid release output');
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, Object.entries(fields).map(([key, value]) => `${key}=${value}\n`).join(''));
  }
  console.log(formatRegistryBundleSummary(report, {
    prefix: `Prepared ${selector}: ${output}`,
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
