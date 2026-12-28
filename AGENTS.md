# AGENTS.md — DinkusKit Commerce

Open-source commerce plugin (`@dinkuskit/commerce`) for EmDash `1.8.0` (Node `24.22.0` per `.nvmrc`). Org guidelines, vision, and security live in [dinkuskit/.github](https://github.com/dinkuskit/.github) ([CONTRIBUTING](https://github.com/dinkuskit/.github/blob/main/CONTRIBUTING.md), [VISION](https://github.com/dinkuskit/.github/blob/main/VISION.md), [SECURITY](https://github.com/dinkuskit/.github/blob/main/SECURITY.md)); feature ownership lives in [FEATURE_MAP.md](FEATURE_MAP.md).

## Boundary

- **Owns:** catalog identity, authoritative prices and sellability, manual availability, `Manage stock?` and single inventory-provider binding, cart, checkout orchestration, orders, receipts, and fulfillment status.
- **Zero network:** zero `network:request`, zero `allowedHosts`, and zero `dinkuskit.com` calls in `emdash-plugin.jsonc` or runtime code.
- **Host seam:** verifies D10 `host_proof_key` HMAC payment evidence from the store host; never calls other plugins directly.
- **Sandbox cap & reserve:** packaged `backend.js` targets `<= 122,880 B` (120 KiB), preserving an `8,192 B` (8 KiB) emergency reserve below EmDash's `131,072 B` (128 KiB) decompressed per-file ceiling alongside the `262,144 B` total and `20`-file bundle limits. `dist/sandbox/plugin.mjs` is labeled separately; enforcement targets packaged `backend.js`. Using any reserve requires an explicit maintainer-approved exception tied to the exact plugin, release, artifact SHA-256, extra bytes, merchant benefit, alternatives tried, remaining emergency room, and dated recovery owner (changes require fresh review; never permanent, blanket, or above `131,072 B`).
- **Non-goals:** does **not** own payment processing (`@dinkuskit/payments`), shipping/postage (`@dinkuskit/ship`), or a production stock ledger (`@dinkuskit/inventory`); never silently falls back between inventory providers.

## Verify before pushing

- `bin/verify-commerce quick` (`npm run verify:quick`) — `typecheck`, `test:unit` (builds package + sandbox bundle), `audit:repo`, `verify:spec`.
- `bin/verify-commerce checks` — `quick` + `npm run test:integration`.
- `bin/verify-commerce core` — `checks`, Playwright `storefront` (`npm run test:sandbox`), and `packaged` (`test:sandbox:orders` + `test:consumer:package`).
- `bin/verify-commerce full` (`npm run verify:full`) — `core` + `npm run test:settings`.
- `npm run build:sandbox` — validates `emdash-plugin.jsonc`, builds sandbox bundle, enforces packaged `backend.js` against the `122,880 B` target (and EmDash Registry `131,072 B` per-file / `262,144 B` total / `20`-file ceilings) with both margins reported separately, and updates `route-manifest.json`.

## Hard traps

- **Source guards (`npm run audit:repo`):** zero explicit `any` (`no-explicit-any`), no empty `catch {}` (outside optional `wakes?.()`), no root `/` path classifiers, and no unguarded `ensureSession` retry inside loops (`scripts/check-source-guards.mjs`).
- **Concurrency & manifest pins:** keep one CAS primitive per mutable collection on racing writes; preserve `peerDependencies.emdash` (`1.8.0`) and `dinkuskit.emdashCompatibility` in `package.json` (`scripts/repo-contract.mjs` fails closed).
- **Changeset required:** every PR needs `.changeset/*.md` (`patch` or `minor` only on `0.x`; empty `---\n\n---\n` for docs/tests/CI-only PRs; checked by `.github/scripts/check-changeset.mjs`; see [docs/RELEASING.md](docs/RELEASING.md)).
- **Reference article & secrets:** update [docs/website/reference/commerce.md](docs/website/reference/commerce.md) in the same PR for user/developer-visible changes (keep `{{version}}` and `{{release_date}}` placeholders). Never commit secrets, `.env*`, `.sql`, or private coordinates; every committed byte is public.

## Gates & links

- **Human gates:** never publish, deploy, mutate production, change secrets/permissions, or merge a PR without explicit owner approval; exact-head **CI + Spark-2 OpenClaw + native ClawSweeper** proof is required before merge.
- **Surface discipline & refs:** default NO to added UI/API/CLI/config surface ([Narrow WHAT / Unconstrained HOW](docs/CHARTER.md#narrow-what--unconstrained-how)) — see [FEATURE_MAP.md](FEATURE_MAP.md), [docs/RELEASING.md](docs/RELEASING.md), and [dinkuskit/.github](https://github.com/dinkuskit/.github).
