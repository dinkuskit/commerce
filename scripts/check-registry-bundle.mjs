import { bundlePlugin } from '@emdash-cms/plugin-cli';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { writeRouteManifest } from './route-manifest.mjs';

// Runs the official Registry packaging validation on the staged sandbox
// source, so a backend over the per-file limit fails the build instead of a
// later installed proof. bundlePlugin enforces the limit; this copy of it
// only reports headroom.
const REGISTRY_FILE_LIMIT_BYTES = 128 * 1024;
async function checkListing(stageDir, listing) {
  const directory = resolve('.tmp/registry-bundle-' + listing);
  await rm(directory, { recursive: true, force: true });
  const extracted = resolve(directory, 'extracted');
  await mkdir(extracted, { recursive: true });
  const artifact = await bundlePlugin({ dir: resolve(stageDir), outDir: resolve(directory, 'build') });
  execFileSync('tar', ['-xf', artifact.tarballPath, '-C', extracted]);
  const backend = await readFile(resolve(extracted, 'backend.js'));
  const manifest = JSON.parse(await readFile(resolve(extracted, 'manifest.json'), 'utf8'));
  console.log([
    'registry_bundle=pass',
    `listing=${listing}`,
    `slug=${manifest.id ?? manifest.slug ?? ''}`,
    `backend_bytes=${backend.byteLength}`,
    `headroom_bytes=${REGISTRY_FILE_LIMIT_BYTES - backend.byteLength}`,
    `backend_sha256=${createHash('sha256').update(backend).digest('hex')}`,
    `capabilities=${(manifest.capabilities ?? []).join(',')}`,
    `allowedHosts=${(manifest.allowedHosts ?? []).join(',')}`,
  ].join(' '));
  return backend;
}
const backend = await checkListing('.tmp/sandbox-source', 'standard');
const selfBackend = await checkListing('.tmp/sandbox-source-self-hosted', 'self-hosted');
console.log(`registry_bundle_both=pass standard_bytes=${backend.byteLength} self_hosted_bytes=${selfBackend.byteLength}`);

const { version } = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
const routeManifest = await writeRouteManifest(resolve('.'), {
  package: '@dinkuskit/commerce', version, file: 'backend.js',
  bytes: backend.byteLength, sha256: createHash('sha256').update(backend).digest('hex'),
});
console.log(`route_manifest=dist/sandbox/route-manifest.json public_routes=${routeManifest.publicRoutes.length} routes=${routeManifest.routes.length}`);
