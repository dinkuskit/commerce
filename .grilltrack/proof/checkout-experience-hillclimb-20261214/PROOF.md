# Proof: Commerce Checkout Quoting & Storage Latency Hillclimb (`D5`)

- **Base Commit**: `96af25fa0f49756f09d75717b6196d1b6deefe4e` (`dinkuskit/commerce@origin/main`)
- **Branch**: `feat/checkout-friction-latency-hillclimb`
- **Spec Provenance**:
  - Clean-room Shopify Checkout One (`c1`) UX/latency teardown: `saari-co/rea-lab#85` (`targets/shopify/teardown/07-checkout-one-ux-and-latency-architecture.md`)
  - 3-provider convergence run: `saari-co/api-oracle#93` (`runId: 20261214-013022-a082`, `candidateHash: a7efce7ab395baf1eb56e9a0c7de2e16c43f61f7ae5af7e531295f56d5cdcbd6`)
  - `dinkuskit/payments` (`7173e3c`): pinned read-only (`D3`), untouched.

---

## 1. Before / After Latency & Storage Round-Trip Diff (`pi-autoresearch` `v2.0.0`, 7 Runs / 4 Kept)

Measured via deterministic virtual-clock harness (`scripts/bench-checkout-experience.mjs`, `4 ms` per storage read, `8 ms` per storage write, weighted across `1` (`0.3`), `5` (`0.5`), and `20` (`0.2`) line baskets with & without coupon+tax add-ons):

| Metric | Baseline (`96af25fa`) | Final (Run #7 + Simplify) | Delta |
| --- | --- | --- | --- |
| **Primary: `virtual_critical_path_ms`** | `566.40 ms` | **`147.20 ms`** | **`-74.0%` (`3.85x` faster)** |
| `1-line` review + start (`plain` / `addons`) | `156 ms` / `31` reads (`13` dups) | **`116 ms` / `21` reads (`3` dups)** | **`-25.6%` latency / `-32.3%` reads** |
| `5-line` review + start (`plain` / `addons`) | `468 ms` / `109` reads (`67` dups) | **`140 ms` / `45` reads (`3` dups)** | **`-70.1%` latency / `-58.7%` reads / `-95.5%` dups** |
| `20-line` review + start (`plain` / `addons`) | `1,428 ms` / `349` reads (`217` dups) | **`212 ms` / `135` reads (`3` dups)** | **`-85.2%` latency / `-61.3%` reads / `-98.6%` dups** |
| `total_storage_reads` (all 6 scenarios) | `978` | **`402`** | **`-58.9%`** |
| `duplicate_storage_reads` (all 6 scenarios) | `594` | **`18`** | **`-97.0%`** |
| `max_inflight` (hard guard `<= 6`) | `1` | **`4`** | **Bounded `<= 6` across 100+ jitter seeds** |
| `wall_median_ms` (25 real runs, 5-line) | `4.002 ms` | **`1.750 ms`** | **`-56.3%` (`2.29x` real CPU/wall speedup)** |
| Registry `backend.js` (`<= 131,072 B` cap) | `129,963 B` (`1,109 B` headroom) | **`130,326 B` (`746 B` headroom)** | **`+363 B` (PASS under 128 KiB cap)** |

---

## 2. What Changed & What the Anti-Gaming Oracle Rejected

### Kept (`src/features/storefront-availability/quote.ts`)
- **Request-scoped singleflight read memos** (`catalog.get`, `prices.get`, `settings.get`, argument-keyed `configurations.query`) scoped strictly inside one `quoteCatalogBasket()` call — zero module-scope caches, zero cross-request state, zero stale reads across mutations or CAS retries.
- **Bounded parallel line resolution** (`CONCURRENCY_LIMIT = 4`, guaranteeing worst-case in-flight `<= 6` even for managed-stock lines) with `Promise.allSettled` preserving exact input order, lowest-index failure precedence, and exact exception propagation (`throw result.reason`).

### Rejected by Oracle During Hillclimb (Proving Anti-Gaming Integrity)
- **Run #2 (`LIMIT = 6`)**: Auto-reverted (`checks_failed`) when managed-item internal `Promise.all` exceeded `max_inflight = 6`.
- **Run #4 (`D6` snapshot pass-through)**: Auto-reverted (`checks_failed`) by checkout test/freshness guards; retained fresh read for safety.
- **Run #5 (`D7` eager shipping read on cart review)**: Auto-reverted (`checks_failed`) for violating the digital-only no-shipping-config invariant (`issue 302`).

---

## 3. Verification Commands & Results

- `npm run build` (including `emdash-plugin validate`, `build-sandbox.mjs`, `check-registry-bundle.mjs`): **PASS** (`worker_bytes=130326`, `backend_bytes=130326`, `headroom_bytes=746`, `backend_sha256=8447a7fd3ccc32a62ff873c10a4033824e7467fc1e5c45fcf4d9ad50ab37e850`).
- `npm run typecheck` (`tsc --noEmit`): **PASS** (`0` errors).
- `node scripts/check-source-guards.mjs`: **PASS** (`source_guards=clean files=158`).
- `node scripts/bench-checkout-experience.mjs --verify`: **PASS** (`ORACLE_VERIFY=PASS`, 100+ randomized storage completion schedules across 1/5/20-line unmanaged + managed + variant + coupon/tax baskets, simultaneous fault precedence, stale `reviewToken` rejection, warm-isolate price-mutation isolation, racing concurrent CAS starts).
- `npm test` (full unit suite across all features, including `tests/registry-build.test.mjs`): **PASS** (`1,042/1,042` passed, `0` failed, `0` skipped).
