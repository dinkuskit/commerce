# Checkout safety checks

`npm run verify:quick` builds the sandbox, runs the unit suite (including
`tests/features/checkout/checkout-invariants.test.mjs`), audits application
sources and runs both TLC configurations. No processor credentials or live
services are needed.

- The build labels `dist/sandbox/plugin.mjs` separately and enforces the packaged
  `backend.js` against Commerce's `122,880 B` (120 KiB) internal target, keeping
  an `8,192 B` (8 KiB) emergency reserve below EmDash's `131,072 B` (128 KiB)
  decompressed per-file ceiling while preserving the `262,144 B` total and
  `20`-file Registry limits. Both `scripts/check-registry-bundle.mjs` and
  `scripts/bench-checkout-experience.mjs` report remaining internal budget and
  remaining Registry capacity separately. Any temporary reserve use requires a
  scoped maintainer exception bound to the exact plugin, release, artifact
  SHA-256, extra bytes, merchant benefit, alternatives tried, emergency room
  left, and dated recovery owner (never permanent, blanket, or over `131,072 B`).
- `npm run audit:repo` uses the locked TypeScript compiler for the structural
  checks in `src`, `cli` and `bin`. For a standalone TypeScript scan use
  `ast-grep scan --rule guards/ast-grep-rules.yml src`. These are syntactic
  checks, not a proof of control flow. The
  checkout driver's `supersededBy` branch fences paid retries.
- The fixed-seed suite runs real checkout, storage and payment settlement
  against synthetic provider outcomes. Refund staging, journal entries and
  per-invocation call limits are test models, not live processor or hosting
  guarantees. To replay after building, run
  `node --test tests/features/checkout/checkout-invariants.test.mjs`.

## TLC
Run `npm run verify:spec` with `tlc` on `PATH`, or set `TLA2TOOLS_JAR` to
the [TLC jar from v1.7.4](https://github.com/tlaplus/tlaplus/releases/tag/v1.7.4)
and have Java available. Repository CI installs and checksums the jar. Local
runs without a checker report a skip; CI treats absence as an error.

The bounded model explores two carts competing for one unit, each priced at
zero or two cents, with replayable capture, void and one-cent refund events.
The normal config must complete. The broken config deliberately creates a
second session on a paid cart. Only TLC exit 12 naming
`PaidCartBlocksRetrySession` satisfies this control; a successful run or an
unrelated failure fails verification.
