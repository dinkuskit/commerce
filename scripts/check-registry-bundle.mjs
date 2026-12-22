import { bundlePlugin } from '@emdash-cms/plugin-cli';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { writeRouteManifest } from './route-manifest.mjs';
import { checkWorkerBundle, releaseBudget } from './repo-contract.mjs';

const worker = await checkWorkerBundle('dist/sandbox/plugin.mjs');
const directory = resolve('.tmp/registry-bundle');
await rm(directory, { recursive: true, force: true });
const extracted = resolve(directory, 'extracted');
await mkdir(extracted, { recursive: true });
const artifact = await bundlePlugin({ dir: resolve('.tmp/sandbox-source'), outDir: resolve(directory, 'build') });
execFileSync('tar', ['-xf', artifact.tarballPath, '-C', extracted]);
const backend = await checkWorkerBundle(resolve(extracted, 'backend.js'), releaseBudget);
const manifest = JSON.parse(await readFile(resolve(extracted, 'manifest.json'), 'utf8'));
console.log([
  'registry_bundle=pass',
  `worker_bytes=${worker.length}`,
  `backend_bytes=${backend.byteLength}`,
  `headroom_bytes=${releaseBudget - backend.byteLength}`,
  `backend_sha256=${createHash('sha256').update(backend).digest('hex')}`,
  `storage=${Object.keys(manifest.storage).sort().join(',')}`,
].join(' '));

const { version } = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
const routeManifest = await writeRouteManifest(resolve('.'), {
  package: '@dinkuskit/commerce', version, file: 'backend.js',
  bytes: backend.byteLength, sha256: createHash('sha256').update(backend).digest('hex'),
});
console.log(`route_manifest=dist/sandbox/route-manifest.json public_routes=${routeManifest.publicRoutes.length} routes=${routeManifest.routes.length}`);
