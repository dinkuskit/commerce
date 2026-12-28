import { bundlePlugin } from '@emdash-cms/plugin-cli';
import { createHash } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { writeRouteManifest } from './route-manifest.mjs';
import {
  REGISTRY_FILE_CEILING_BYTES,
  checkWorkerBundle,
  formatRegistryBundleSummary,
  inspectRegistryTarball,
  loadReserveExceptionInput,
  parseSharedBundleFlags,
  readPackagePluginIdentity,
  resolveBundleBaseline,
} from './repo-contract.mjs';

function parseArgs(argv) {
  const { baselineBytes, exceptionPath, rest } = parseSharedBundleFlags(argv);
  const options = {
    tarball: null,
    worker: null,
    baselineBytes,
    exceptionPath,
    json: false,
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--tarball') {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing value for --tarball');
      options.tarball = value;
    } else if (arg === '--worker') {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing value for --worker');
      options.worker = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const baseline = resolveBundleBaseline(options.baselineBytes);
const { exception } = await loadReserveExceptionInput({ exceptionPath: options.exceptionPath });

const inspectOnly = Boolean(options.tarball);
let workerArtifact = null;
let workerBytes = null;
let workerSha256 = null;
let expectedIdentity = null;
let tarballPath;
let extractDir;

if (inspectOnly) {
  tarballPath = resolve(options.tarball);
  if (options.worker) {
    workerArtifact = options.worker;
    const worker = await checkWorkerBundle(resolve(options.worker), REGISTRY_FILE_CEILING_BYTES);
    workerBytes = worker.byteLength;
    workerSha256 = createHash('sha256').update(worker).digest('hex');
  }
} else {
  expectedIdentity = await readPackagePluginIdentity(resolve('.'));
  workerArtifact = options.worker ?? 'dist/sandbox/plugin.mjs';
  const worker = await checkWorkerBundle(resolve(workerArtifact), REGISTRY_FILE_CEILING_BYTES);
  workerBytes = worker.byteLength;
  workerSha256 = createHash('sha256').update(worker).digest('hex');

  const directory = resolve('.tmp/registry-bundle');
  await rm(directory, { recursive: true, force: true });
  extractDir = resolve(directory, 'extracted');
  await mkdir(extractDir, { recursive: true });
  const artifact = await bundlePlugin({
    dir: resolve('.tmp/sandbox-source'),
    outDir: resolve(directory, 'build'),
  });
  tarballPath = artifact.tarballPath;
}

const { report, manifest } = await inspectRegistryTarball(tarballPath, {
  extractDir,
  plugin: expectedIdentity?.plugin ?? null,
  manifestPlugin: expectedIdentity?.manifestPlugin ?? null,
  release: expectedIdentity?.release ?? null,
  baselineBytes: baseline.bytes,
  baselineName: baseline.name,
  baselineCommit: baseline.commit,
  exception,
});

const storage = manifest?.storage ? Object.keys(manifest.storage).sort() : [];
const payload = {
  ...report,
  workerArtifact,
  workerBytes,
  workerSha256,
  storage,
};

if (!report.ok) {
  if (options.json) {
    console.error(JSON.stringify(payload, null, 2));
  } else {
    console.error(formatRegistryBundleSummary(report, {
      prefix: 'registry_bundle=fail',
      workerArtifact,
      workerBytes,
    }));
    for (const error of report.errors) console.error(error);
  }
  process.exit(1);
}

if (options.json) {
  console.log(JSON.stringify(payload, null, 2));
} else {
  console.log(formatRegistryBundleSummary(report, {
    prefix: 'registry_bundle=pass',
    workerArtifact,
    workerBytes,
    storage,
  }));
}

if (!inspectOnly) {
  const routeManifest = await writeRouteManifest(resolve('.'), {
    package: '@dinkuskit/commerce',
    version: expectedIdentity.release,
    file: 'backend.js',
    bytes: report.bytes,
    sha256: report.sha256,
  });
  if (!options.json) {
    console.log(
      `route_manifest=dist/sandbox/route-manifest.json public_routes=${routeManifest.publicRoutes.length} routes=${routeManifest.routes.length}`,
    );
  }
}
