import { resolve } from 'node:path';
import {
  BASELINE_BYTES_ENV,
  RESERVE_EXCEPTION_ENV,
  repositoryRoot,
  resolveReserveExceptionPath,
} from '../../scripts/repo-contract.mjs';

export function releaseFixtureEnv({ currentCheckout = false, overrides = {}, parent = process.env } = {}) {
  const env = { ...parent };
  if (currentCheckout) {
    // Release preparation runs in a temporary directory, not the checkout.
    const approval = resolveReserveExceptionPath(null, parent);
    if (approval) env[RESERVE_EXCEPTION_ENV] = resolve(repositoryRoot, approval);
  } else {
    delete env[RESERVE_EXCEPTION_ENV];
    delete env[BASELINE_BYTES_ENV];
  }
  return Object.assign(env, overrides);
}
