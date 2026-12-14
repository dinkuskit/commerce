# DinkusKit Commerce Charter

## Public clean-room origin

DinkusKit Commerce starts public with a new, independent Git history. A prior
private implementation may inform later research, but its repository history,
artifacts, private rationale, and files are not imported. Useful behavior is
ported one bounded slice at a time, reviewed with its complete dependency
closure, and committed here as new public work with fresh proof.

## Product boundary

DinkusKit Commerce is the reusable EmDash commerce layer:

- sellable product, variant, and SKU identity;
- authoritative price, currency, and sellability;
- a per-product `Manage stock?` choice and one configured inventory provider;
- cart, Stripe-first checkout orchestration, Commerce receipts, and orders;
- human-operable EmDash admin and agent-oriented application surfaces.

Commerce does not own physical stock truth. Managed products fail closed when
their configured inventory provider is unavailable; there is no local quantity
or silent fallback. DinkusKit Inventory is the default first-party provider.

## Initial delivery boundary (historical)

This paragraph records the first commit, not current release status; see the
[README status](../README.md#status) for the maintained description.

This repository began at charter stage. The package manifest is private at
`0.0.0`, and the first commit contains no installable commerce implementation.
Implementation starts only after a focused product slice is grilled and locked.

## Narrow WHAT / Unconstrained HOW

### Hard Admission Gate on WHAT (5 Binary Checks)

Default **NO** to any added or altered merchant- or integrator-facing surface
(UI screen/control, setting, CLI flag, env var, public API route/field, or
operator-visible schema). Merge only when all 5 are **YES**:

1. **Evidence of Need:** Linked public issue shows recurring friction or cash,
   payment, or inventory correctness risk.
2. **Subtract First:** Proven it cannot be solved by deleting, collapsing, or
   fixing an existing screen, workflow, or default.
3. **Zero-Config / Minimum Delta:** Works safely out of the box with zero new
   required settings or knobs; every added surface element is necessary.
4. **Explicit Bounded State & Compatibility:** Finite explicit states; retained
   workflows and rollback/migration recovery paths are tested.
5. **Maintainer Admission:** Explicit maintainer approval of this exact surface
   delta recorded in `.grilltrack/ledger.json` (and `FEATURE_MAP.md` if
   visible).

**Middle-ground rules:**
- **New shipped config flag / env knob for an optimization:** Reject by default
  (benchmark both paths, hardcode the winner). Any exposed knob **is WHAT**.
- **Purely internal schema migration** (e.g., covering index, zero operator
  steps, zero payload diff, safe under mixed-version/retry): **HOW**.
- **Deleting a screen or knob (Subtraction):** Fast-track **WHAT** (prove
  retained workflows still pass + transition path + maintainer approval).

### Unconstrained HOW — PDI Route Packet

`HOW`-only PRs do not require `.grilltrack/ledger.json` edits. Keep the `10x`
search anchor separate from the predeclared keep threshold (never make `10x` a
hard CI gate), and mechanically verify `git diff` touches **zero** declared
read-only oracle/fixture paths:

```markdown
# PDI Route Packet: <Title>

## 1. Frozen WHAT (Immutable Contract & Boundary)
- **Editable Scope:** `<allowed paths/modules>`
- **Frozen Surface:** Zero changes to public APIs, CLI/env flags, UI flows, wire formats, or operator-visible schemas.
- **State / Invariant Contract:** `<explicit state-machine, property invariants, or precision/compatibility bounds>`

## 2. One Scalar Metric & Ambitious Anchor
- **Primary Metric:** `<single scalar + unit, up or down>` | **Command:** `<deterministic command>`
- **Baseline -> Anchor -> Keep Threshold:** `<B>` -> **`<10x-style PDI anchor>`** | **Keep iff:** `<predeclared repeatable win>` (never make `10x` a hard CI gate).
- **Budget:** `<time or N trials>`

## 3. Hard Anti-Gaming Correctness Oracle (Read-Only Paths)
- **Read-Only Oracle/Fixture Paths:** `<exact paths>` *(keep/revert harness MUST mechanically verify `git diff` touches ZERO of these paths)*.
- **Gate Command (must exit 0):** `<unit + conformance/invariant + negative/retry/concurrency checks>`
- **Held-Out Check:** `<seed or fixture outside inner tuning loop>`

## 4. Forbidden Tactics
- No editing/weakening oracle, benchmark, or fixture files; no new config flags/fallback soup; no silent precision/validation/security cuts; no secrets or private data in public output.

## 5. Keep / Revert / Stop / Escalate
- **Keep** iff oracle exits `0`, zero read-only path edits, metric beats keep threshold repeatably, and complexity stays flat or drops.
- **Revert** immediately on oracle failure, noise wash, or dead scaffolding.
- **Stop & Escalate** at budget exhaustion or if a `>2x` win requires changing `WHAT` (propose the surface change separately; never widen scope mid-run).
```
