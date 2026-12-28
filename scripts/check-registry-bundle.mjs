import { bundlePlugin } from '@emdash-cms/plugin-cli';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { writeRouteManifest } from './route-manifest.mjs';
import {
  REGISTRY_FILE_CEILING_BYTES,
  checkWorkerBundle,
  formatSignedDelta,
  inspectRegistryTarball,
} from './repo-contract.mjs';

function parseArgs(argv) {
  const options = {
    tarball: null,
    worker: null,
    baselineBytes: null,
    exceptionPath: null,
    now: undefined,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--tarball') {
      options.tarball = argv[++i] ?? null;
    } else if (arg === '--worker') {
      options.worker = argv[++i] ?? null;
    } else if (arg === '--baseline-bytes') {
      const raw = argv[++i];
      if (raw === undefined || !/^\d+$/.test(raw)) {
        throw new Error(`Invalid --baseline-bytes value: ${raw}`);
      }
      options.baselineBytes = Number(raw);
    } else if (arg === '--exception') {
      options.exceptionPath = argv[++i] ?? null;
    } else if (arg === '--now') {
      options.now = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (options.baselineBytes === null && process.env.COMMERCE_BUNDLE_BASELINE_BYTES) {
    const raw = process.env.COMMERCE_BUNDLE_BASELINE_BYTES.trim();
    if (!/^\d+$/.test(raw)) {
      throw new Error(`Invalid COMMERCE_BUNDLE_BASELINE_BYTES value: ${raw}`);
    }
    options.baselineBytes = Number(raw);
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const exception = options.exceptionPath
  ? JSON.parse(await readFile(resolve(options.exceptionPath), 'utf8'))
  : null;

const inspectOnly = Boolean(options.tarball);
let workerArtifact = null;
let workerBytes = null;
let workerSha256 = null;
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
  baselineBytes: options.baselineBytes,
  exception,
  now: options.now,
});

const payload = {
  ...report,
  workerArtifact,
  workerBytes,
  workerSha256,
  storage: manifest?.storage ? Object.keys(manifest.storage).sort() : [],
};

if (!report.ok) {
  if (options.json) {
    console.error(JSON.stringify(payload, null, 2));
  } else {
    console.error([
      'registry_bundle=fail',
      `status=${report.status}`,
      ...(report.plugin ? [`plugin=${report.plugin}`] : []),
      ...(report.release ? [`release=${report.release}`] : []),
      `artifact=${report.artifact}`,
      ...(workerArtifact ? [`worker_artifact=${workerArtifact}`, `worker_bytes=${workerBytes}`] : []),
      `backend_bytes=${report.bytes}`,
      `baseline_bytes=${report.baselineBytes ?? 'n/a'}`,
      `delta_bytes=${formatSignedDelta(report.deltaBytes)}`,
      `internal_budget_bytes=${report.internalBudgetBytes}`,
      `internal_budget_remaining_bytes=${report.internalBudgetRemainingBytes ?? 'n/a'}`,
      `registry_ceiling_bytes=${report.registryCeilingBytes}`,
      `registry_capacity_remaining_bytes=${report.registryCapacityRemainingBytes ?? 'n/a'}`,
      `bundle_total_bytes=${report.bundleTotalBytes}`,
      `bundle_total_remaining_bytes=${report.bundleTotalRemainingBytes}`,
      `bundle_file_count=${report.bundleFileCount}`,
      `bundle_file_count_remaining=${report.bundleFileCountRemaining}`,
      `exception_applied=${report.exceptionApplied}`,
      ...(report.sha256 ? [`backend_sha256=${report.sha256}`] : []),
    ].join(' '));
    for (const error of report.errors) console.error(error);
  }
  process.exit(1);
}

if (options.json) {
  console.log(JSON.stringify(payload, null, 2));
} else {
  console.log([
    'registry_bundle=pass',
    `status=${report.status}`,
    ...(report.plugin ? [`plugin=${report.plugin}`] : []),
    ...(report.release ? [`release=${report.release}`] : []),
    `artifact=${report.artifact}`,
    ...(workerArtifact ? [`worker_artifact=${workerArtifact}`, `worker_bytes=${workerBytes}`] : []),
    `backend_bytes=${report.bytes}`,
    `baseline_bytes=${report.baselineBytes ?? 'n/a'}`,
    `delta_bytes=${formatSignedDelta(report.deltaBytes)}`,
    `internal_budget_bytes=${report.internalBudgetBytes}`,
    `internal_budget_remaining_bytes=${report.internalBudgetRemainingBytes}`,
    `registry_ceiling_bytes=${report.registryCeilingBytes}`,
    `registry_capacity_remaining_bytes=${report.registryCapacityRemainingBytes}`,
    `bundle_total_bytes=${report.bundleTotalBytes}`,
    `bundle_total_remaining_bytes=${report.bundleTotalRemainingBytes}`,
    `bundle_file_count=${report.bundleFileCount}`,
    `bundle_file_count_remaining=${report.bundleFileCountRemaining}`,
    `exception_applied=${report.exceptionApplied}`,
    `backend_sha256=${report.sha256}`,
    ...(manifest?.storage ? [`storage=${Object.keys(manifest.storage).sort().join(',')}`] : []),
  ].join(' '));
}

if (!inspectOnly) {
  const { version } = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
  const routeManifest = await writeRouteManifest(resolve('.'), {
    package: '@dinkuskit/commerce',
    version,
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
