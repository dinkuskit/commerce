import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildPlugin } from "@emdash-cms/plugin-cli";

import { BETA_SLUG_SUFFIX, effectiveSelector } from "../scripts/beta-release.mjs";
import { stageRegistryListing } from "../scripts/stage-registry-listing.mjs";
import {
  BASELINE_BYTES_ENV,
  EMERGENCY_RESERVE_BYTES,
  FIRST_PILOT_BASELINE,
  INTERNAL_TARGET_BYTES,
  REGISTRY_FILE_CEILING_BYTES,
  REGISTRY_FILE_COUNT_CEILING,
  REGISTRY_TOTAL_CEILING_BYTES,
  RESERVE_EXCEPTION_ENV,
  auditRepository,
  checkWorkerBundle,
  evaluateArtifactBudget,
  evaluateRegistryBundle,
  formatSignedDelta,
  releaseBudget,
  repositoryRoot,
  workerBudget,
} from "../scripts/repo-contract.mjs";

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function isoDateOffset(days) {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

function makeSyntheticException(bytes, sha256, overrides = {}) {
  const extraBytes = bytes - INTERNAL_TARGET_BYTES;
  return {
    plugin: "dinkus-commerce",
    release: "0.10.0",
    artifact: "backend.js",
    artifactSha256: sha256,
    extraBytes,
    emergencyCapacityRemainingBytes: REGISTRY_FILE_CEILING_BYTES - bytes,
    merchantBenefit: "Synthetic checkout reliability fixture",
    alternativesTried: ["Removed duplicate helper strings", "Tested literal sharing"],
    approvingMaintainer: "synthetic-maintainer",
    recoveryOwner: "synthetic-owner",
    recoveryBy: isoDateOffset(14),
    reference: "synthetic-fixture-only",
    ...overrides,
  };
}

function runNodeScript(scriptRelativePath, args = [], { cwd = repositoryRoot, env = {} } = {}) {
  const script = join(repositoryRoot, scriptRelativePath);
  const runEnv = { ...process.env, ...env };
  if (!(RESERVE_EXCEPTION_ENV in env)) delete runEnv[RESERVE_EXCEPTION_ENV];
  if (!(BASELINE_BYTES_ENV in env)) delete runEnv[BASELINE_BYTES_ENV];
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      cwd,
      env: runEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: error.status ?? 1,
      stdout: error.stdout?.toString() ?? "",
      stderr: error.stderr?.toString() ?? "",
    };
  }
}

function runCheckBundleCli(args, options = {}) {
  return runNodeScript("scripts/check-registry-bundle.mjs", args, options);
}

test("Workers budget rejects missing, empty and oversized output and accepts the exact byte limit", async t => {
  const root = await mkdtemp(join(tmpdir(), "commerce-worker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "plugin.mjs");
  await assert.rejects(checkWorkerBundle(path), { code: "ENOENT" });
  await writeFile(path, "");
  await assert.rejects(checkWorkerBundle(path), /bundle 0 bytes/);
  await writeFile(path, "é".repeat(65536));
  assert.equal((await checkWorkerBundle(path)).length, 131072);
  await writeFile(path, Buffer.alloc(131073));
  await assert.rejects(checkWorkerBundle(path), /bundle 131073 bytes/);
});

test("the release gate retains 120 KiB internal target, 8 KiB reserve, and EmDash Registry ceilings", async t => {
  assert.deepEqual(
    [
      INTERNAL_TARGET_BYTES,
      EMERGENCY_RESERVE_BYTES,
      REGISTRY_FILE_CEILING_BYTES,
      REGISTRY_TOTAL_CEILING_BYTES,
      REGISTRY_FILE_COUNT_CEILING,
      releaseBudget,
      workerBudget,
    ],
    [122_880, 8_192, 131_072, 262_144, 20, 122_880, 131_072],
  );
  const root = await mkdtemp(join(tmpdir(), "commerce-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "backend.js");
  await writeFile(path, Buffer.alloc(releaseBudget));
  assert.equal((await checkWorkerBundle(path, releaseBudget)).length, 122_880);
  await writeFile(path, Buffer.alloc(releaseBudget + 1));
  await assert.rejects(checkWorkerBundle(path, releaseBudget), /bundle 122881 bytes, expected 1..122880/);
  const checkScript = await readFile(join(repositoryRoot, "scripts/check-registry-bundle.mjs"), "utf8");
  assert.match(checkScript, /inspectRegistryTarball\(/);
  assert.match(checkScript, /formatRegistryBundleSummary\(/);
  assert.doesNotMatch(checkScript, /--now/);
  assert.deepEqual(FIRST_PILOT_BASELINE, {
    name: "commerce-pilot-cb3e632b",
    commit: "cb3e632bd32602487f068bba71c0c2aaf8e88264",
    artifact: "backend.js",
    bytes: 122_879,
  });
  assert.equal(formatSignedDelta(0), "+0");
  assert.equal(formatSignedDelta(12), "+12");
  assert.equal(formatSignedDelta(-7), "-7");
  assert.equal(formatSignedDelta(null), "n/a");
});

test("reserve budget evaluation enforces normal, exact target, one byte over, scoped approvals, expiry, mismatches, and upstream ceiling", () => {
  const normalBuf = Buffer.alloc(119_445, 0x61);
  const normal = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: normalBuf.byteLength,
    sha256: sha256Hex(normalBuf),
    plugin: "dinkus-commerce",
    release: "0.10.0",
    baselineBytes: 119_445,
  });
  assert.equal(normal.ok, true);
  assert.equal(normal.status, "within-target");
  assert.equal(normal.exceptionApplied, false);
  assert.equal(normal.deltaBytes, 0);
  assert.equal(normal.internalBudgetRemainingBytes, 3_435);
  assert.equal(normal.registryCapacityRemainingBytes, 11_627);

  // Exact internal target: 122,880 B passes without approval
  const exactBuf = Buffer.alloc(INTERNAL_TARGET_BYTES, 0x62);
  const exact = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: exactBuf.byteLength,
    sha256: sha256Hex(exactBuf),
    plugin: "dinkus-commerce",
    release: "0.10.0",
    baselineBytes: 119_445,
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.status, "within-target");
  assert.equal(exact.deltaBytes, 3_435);
  assert.equal(exact.internalBudgetRemainingBytes, 0);
  assert.equal(exact.registryCapacityRemainingBytes, 8_192);

  // One byte over internal target: 122,881 B fails without approval
  const oneOverBuf = Buffer.alloc(INTERNAL_TARGET_BYTES + 1, 0x63);
  const oneOver = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: oneOverBuf.byteLength,
    sha256: sha256Hex(oneOverBuf),
    plugin: "dinkus-commerce",
    release: "0.10.0",
  });
  assert.equal(oneOver.ok, false);
  assert.equal(oneOver.internalBudgetRemainingBytes, -1);
  assert.equal(oneOver.registryCapacityRemainingBytes, 8_191);
  assert.match(oneOver.errors[0], /exceeds internal target of 122880 bytes by 1 bytes/);

  // Narrowly approved synthetic exception inside the 8 KiB reserve (library-level deterministic clock)
  const reserveBuf = Buffer.alloc(124_000, 0x64);
  const reserveSha = sha256Hex(reserveBuf);
  const validException = makeSyntheticException(reserveBuf.byteLength, reserveSha, { recoveryBy: "2027-01-15" });
  const approved = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: reserveBuf.byteLength,
    sha256: reserveSha,
    plugin: "dinkus-commerce",
    release: "0.10.0",
    baselineBytes: 122_879,
    exception: validException,
    now: "2026-12-28",
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.status, "approved-reserve-exception");
  assert.equal(approved.exceptionApplied, true);
  assert.equal(approved.deltaBytes, 1_121);
  assert.equal(approved.internalBudgetRemainingBytes, -1_120);
  assert.equal(approved.registryCapacityRemainingBytes, 7_072);

  // Valid on the exact recoveryBy date
  const onRecoveryDate = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: reserveBuf.byteLength,
    sha256: reserveSha,
    plugin: "dinkus-commerce",
    release: "0.10.0",
    exception: validException,
    now: "2027-01-15",
  });
  assert.equal(onRecoveryDate.ok, true);

  // Expired approval is rejected
  const expired = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: reserveBuf.byteLength,
    sha256: reserveSha,
    plugin: "dinkus-commerce",
    release: "0.10.0",
    exception: validException,
    now: "2027-01-16",
  });
  assert.equal(expired.ok, false);
  assert.match(expired.errors.join("\n"), /expired on 2027-01-15/);

  // Invalid calendar date is rejected
  const invalidDate = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: reserveBuf.byteLength,
    sha256: reserveSha,
    plugin: "dinkus-commerce",
    release: "0.10.0",
    exception: makeSyntheticException(reserveBuf.byteLength, reserveSha, { recoveryBy: "2027-02-30" }),
    now: "2026-12-28",
  });
  assert.equal(invalidDate.ok, false);
  assert.match(invalidDate.errors.join("\n"), /valid YYYY-MM-DD calendar date/);

  // Mismatched plugin, release, artifact, digest, extraBytes, emergency room, missing fields, and blanket overrides are all rejected
  const mismatchCases = [
    ["plugin mismatch", { plugin: "dinkus-payments" }, /plugin "dinkus-payments" does not match "dinkus-commerce"/],
    ["release mismatch", { release: "0.9.9" }, /release "0\.9\.9" does not match "0\.10\.0"/],
    ["artifact mismatch", { artifact: "dist/sandbox/plugin.mjs" }, /artifact "dist\/sandbox\/plugin\.mjs" does not match "backend\.js"/],
    ["changed artifact digest", { artifactSha256: "0".repeat(64) }, /fresh review required/],
    ["extraBytes mismatch", { extraBytes: 1_119 }, /extraBytes 1119 does not match measured overage 1120/],
    ["emergency room mismatch", { emergencyCapacityRemainingBytes: 7_071 }, /emergencyCapacityRemainingBytes 7071 does not match remaining Registry capacity 7072/],
    ["missing merchantBenefit", { merchantBenefit: "   " }, /merchantBenefit/],
    ["empty alternativesTried", { alternativesTried: [] }, /alternativesTried/],
    ["blanket wildcard plugin", { plugin: "*" }, /no wildcards or blanket overrides/],
    ["permanent override flag", { permanent: true }, /no permanent or blanket overrides/],
    ["missing approvingMaintainer", { approvingMaintainer: "" }, /approvingMaintainer/],
    ["missing recoveryOwner", { recoveryOwner: "TBD" }, /recoveryOwner/],
  ];
  for (const [label, overrides, pattern] of mismatchCases) {
    const res = evaluateArtifactBudget({
      artifact: "backend.js",
      bytes: reserveBuf.byteLength,
      sha256: reserveSha,
      plugin: "dinkus-commerce",
      release: "0.10.0",
      exception: makeSyntheticException(reserveBuf.byteLength, reserveSha, overrides),
      now: "2026-12-28",
    });
    assert.equal(res.ok, false, `${label} must fail`);
    assert.match(res.errors.join("\n"), pattern, label);
  }

  // Exact upstream EmDash per-file ceiling (131,072 B): rejected without approval, accepted with exact scoped approval
  const ceilingBuf = Buffer.alloc(REGISTRY_FILE_CEILING_BYTES, 0x65);
  const ceilingSha = sha256Hex(ceilingBuf);
  const ceilingUnapproved = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: ceilingBuf.byteLength,
    sha256: ceilingSha,
    plugin: "dinkus-commerce",
    release: "0.10.0",
  });
  assert.equal(ceilingUnapproved.ok, false);
  assert.equal(ceilingUnapproved.registryCapacityRemainingBytes, 0);

  const ceilingApproved = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: ceilingBuf.byteLength,
    sha256: ceilingSha,
    plugin: "dinkus-commerce",
    release: "0.10.0",
    exception: makeSyntheticException(ceilingBuf.byteLength, ceilingSha),
    now: "2026-12-28",
  });
  assert.equal(ceilingApproved.ok, true);
  assert.equal(ceilingApproved.status, "approved-reserve-exception");
  assert.equal(ceilingApproved.internalBudgetRemainingBytes, -8_192);
  assert.equal(ceilingApproved.registryCapacityRemainingBytes, 0);

  // One byte over upstream EmDash ceiling (131,073 B): REJECTED EVEN WITH APPROVAL
  const overCeilingBuf = Buffer.alloc(REGISTRY_FILE_CEILING_BYTES + 1, 0x66);
  const overCeilingSha = sha256Hex(overCeilingBuf);
  const overCeilingWithApproval = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: overCeilingBuf.byteLength,
    sha256: overCeilingSha,
    plugin: "dinkus-commerce",
    release: "0.10.0",
    exception: makeSyntheticException(overCeilingBuf.byteLength, overCeilingSha, {
      extraBytes: 8_193,
      emergencyCapacityRemainingBytes: 0,
    }),
    now: "2026-12-28",
  });
  assert.equal(overCeilingWithApproval.ok, false);
  assert.equal(overCeilingWithApproval.registryCapacityRemainingBytes, -1);
  assert.match(overCeilingWithApproval.errors.join("\n"), /exceeds upstream EmDash Registry decompressed per-file ceiling of 131072 bytes.*cannot be overridden even with approval/);
});

test("Registry bundle evaluation preserves aggregate decompressed total and file-count limits", () => {
  const okEntries = [
    { name: "backend.js", bytes: 120_000, sha256: "a".repeat(64) },
    { name: "manifest.json", bytes: 8_000, sha256: "b".repeat(64) },
    { name: "asset.bin", bytes: REGISTRY_TOTAL_CEILING_BYTES - 128_000, sha256: "c".repeat(64) },
  ];
  // Split asset so every file is <= 131,072 while total == 262,144
  okEntries.pop();
  okEntries.push({ name: "asset-1.bin", bytes: 100_000, sha256: "c".repeat(64) });
  okEntries.push({ name: "asset-2.bin", bytes: 34_144, sha256: "d".repeat(64) });
  const atTotalLimit = evaluateRegistryBundle({ entries: okEntries, plugin: "dinkus-commerce", release: "0.10.0" });
  assert.equal(atTotalLimit.ok, true);
  assert.equal(atTotalLimit.bundleTotalBytes, REGISTRY_TOTAL_CEILING_BYTES);
  assert.equal(atTotalLimit.bundleTotalRemainingBytes, 0);

  const overTotalLimit = evaluateRegistryBundle({
    entries: [...okEntries, { name: "extra-byte.txt", bytes: 1, sha256: "e".repeat(64) }],
    plugin: "dinkus-commerce",
    release: "0.10.0",
  });
  assert.equal(overTotalLimit.ok, false);
  assert.match(overTotalLimit.errors.join("\n"), /total decompressed size 262145 bytes exceeds EmDash Registry maximum of 262144/);

  const twentyFiles = [
    { name: "backend.js", bytes: 10_000, sha256: "a".repeat(64) },
    ...Array.from({ length: 19 }, (_, idx) => ({ name: `f-${String(idx).padStart(2, "0")}.txt`, bytes: 10, sha256: "b".repeat(64) })),
  ];
  const atFileCountLimit = evaluateRegistryBundle({ entries: twentyFiles, plugin: "dinkus-commerce", release: "0.10.0" });
  assert.equal(atFileCountLimit.ok, true);
  assert.equal(atFileCountLimit.bundleFileCount, 20);
  assert.equal(atFileCountLimit.bundleFileCountRemaining, 0);

  const overFileCountLimit = evaluateRegistryBundle({
    entries: [...twentyFiles, { name: "f-20.txt", bytes: 10, sha256: "c".repeat(64) }],
    plugin: "dinkus-commerce",
    release: "0.10.0",
  });
  assert.equal(overFileCountLimit.ok, false);
  assert.match(overFileCountLimit.errors.join("\n"), /contains 21 files, exceeds EmDash Registry maximum of 20/);

  // Secondary non-backend file over 128 KiB is rejected even when backend.js is small
  const oversizedSecondary = evaluateRegistryBundle({
    entries: [
      { name: "backend.js", bytes: 10_000, sha256: "a".repeat(64) },
      { name: "manifest.json", bytes: REGISTRY_FILE_CEILING_BYTES + 1, sha256: "b".repeat(64) },
    ],
    plugin: "dinkus-commerce",
    release: "0.10.0",
  });
  assert.equal(oversizedSecondary.ok, false);
  assert.match(oversizedSecondary.errors.join("\n"), /File manifest\.json is 131073 bytes, exceeds EmDash Registry decompressed per-file ceiling of 131072/);
});

async function buildSyntheticTarball(root, name, files) {
  const stage = join(root, `${name}-stage`);
  await mkdir(stage, { recursive: true });
  for (const [fileName, contents] of Object.entries(files)) {
    const dest = join(stage, fileName);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, contents);
  }
  const tarball = join(root, `${name}.tar.gz`);
  execFileSync("tar", ["-czf", tarball, "-C", stage, "."]);
  return tarball;
}

test("check-registry-bundle CLI exercises synthetic packaged tarballs with real-time expiry, default pilot baseline, overrides, and upstream failure cases", async t => {
  const root = await mkdtemp(join(tmpdir(), "commerce-tarball-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = JSON.stringify({ id: "dinkus-commerce", version: "0.10.0", storage: { checkout_carts: {} } });

  // 1. Normal tarball defaults to named first-pilot baseline and accepts explicit override
  const normalBuf = Buffer.alloc(119_445, 0x41);
  const normalTar = await buildSyntheticTarball(root, "normal", { "backend.js": normalBuf, "manifest.json": manifest });
  const defaultBaselineRes = runCheckBundleCli(["--tarball", normalTar, "--json"]);
  assert.equal(defaultBaselineRes.status, 0, defaultBaselineRes.stderr);
  const defaultBaselineJson = JSON.parse(defaultBaselineRes.stdout);
  assert.equal(defaultBaselineJson.baselineName, FIRST_PILOT_BASELINE.name);
  assert.equal(defaultBaselineJson.baselineBytes, FIRST_PILOT_BASELINE.bytes);
  assert.equal(defaultBaselineJson.deltaBytes, 119_445 - FIRST_PILOT_BASELINE.bytes);

  const overrideRes = runCheckBundleCli(["--tarball", normalTar, "--baseline-bytes", "119000", "--json"]);
  assert.equal(overrideRes.status, 0, overrideRes.stderr);
  const overrideJson = JSON.parse(overrideRes.stdout);
  assert.equal(overrideJson.ok, true);
  assert.equal(overrideJson.status, "within-target");
  assert.equal(overrideJson.bytes, 119_445);
  assert.equal(overrideJson.baselineName, "override");
  assert.equal(overrideJson.deltaBytes, 445);
  assert.equal(overrideJson.internalBudgetRemainingBytes, 3_435);
  assert.equal(overrideJson.registryCapacityRemainingBytes, 11_627);
  assert.equal(overrideJson.bundleFileCount, 2);

  // Clock override flag (--now) is strictly rejected in real CLI paths
  const rejectedClockRes = runCheckBundleCli(["--tarball", normalTar, "--now", "2026-12-28"]);
  assert.equal(rejectedClockRes.status, 1);
  assert.match(rejectedClockRes.stderr, /Unknown argument: --now/);

  // 2. One byte over target fails without approval
  const overTargetTar = await buildSyntheticTarball(root, "over-target", {
    "backend.js": Buffer.alloc(INTERNAL_TARGET_BYTES + 1, 0x42),
    "manifest.json": manifest,
  });
  const overTargetRes = runCheckBundleCli(["--tarball", overTargetTar]);
  assert.equal(overTargetRes.status, 1);
  assert.match(overTargetRes.stderr, /registry_bundle=fail/);
  assert.match(overTargetRes.stderr, /internal_budget_remaining_bytes=-1/);
  assert.match(overTargetRes.stderr, /registry_capacity_remaining_bytes=8191/);

  // 3. Narrowly approved synthetic exception passes (real wall-clock time), expired fails, changed bytes at same size fails
  const reserveBuf = Buffer.alloc(124_000, 0x43);
  const reserveTar = await buildSyntheticTarball(root, "reserve", { "backend.js": reserveBuf, "manifest.json": manifest });
  const exceptionFile = join(root, "exception.json");
  await writeFile(exceptionFile, JSON.stringify(makeSyntheticException(reserveBuf.byteLength, sha256Hex(reserveBuf))));

  const approvedRes = runCheckBundleCli(["--tarball", reserveTar, "--exception", exceptionFile, "--json"]);
  assert.equal(approvedRes.status, 0, approvedRes.stderr);
  const approvedJson = JSON.parse(approvedRes.stdout);
  assert.equal(approvedJson.status, "approved-reserve-exception");
  assert.equal(approvedJson.exceptionApplied, true);
  assert.equal(approvedJson.internalBudgetRemainingBytes, -1_120);
  assert.equal(approvedJson.registryCapacityRemainingBytes, 7_072);

  const expiredFile = join(root, "expired-exception.json");
  await writeFile(
    expiredFile,
    JSON.stringify(makeSyntheticException(reserveBuf.byteLength, sha256Hex(reserveBuf), { recoveryBy: isoDateOffset(-1) })),
  );
  const expiredRes = runCheckBundleCli(["--tarball", reserveTar, "--exception", expiredFile]);
  assert.equal(expiredRes.status, 1);
  assert.match(expiredRes.stderr, /expired on/);

  const mutatedTar = await buildSyntheticTarball(root, "reserve-mutated", {
    "backend.js": Buffer.alloc(124_000, 0x44),
    "manifest.json": manifest,
  });
  const mutatedRes = runCheckBundleCli(["--tarball", mutatedTar, "--exception", exceptionFile]);
  assert.equal(mutatedRes.status, 1);
  assert.match(mutatedRes.stderr, /fresh review required/);

  // 4. Upstream ceiling boundary (131,072 B) passes only with scoped approval; 131,073 B fails even with approval
  const ceilingBuf = Buffer.alloc(REGISTRY_FILE_CEILING_BYTES, 0x45);
  const ceilingTar = await buildSyntheticTarball(root, "ceiling", { "backend.js": ceilingBuf, "manifest.json": manifest });
  const ceilingExFile = join(root, "ceiling-exception.json");
  await writeFile(ceilingExFile, JSON.stringify(makeSyntheticException(ceilingBuf.byteLength, sha256Hex(ceilingBuf))));
  assert.equal(runCheckBundleCli(["--tarball", ceilingTar]).status, 1);
  assert.equal(runCheckBundleCli(["--tarball", ceilingTar, "--exception", ceilingExFile]).status, 0);

  const overCeilingBuf = Buffer.alloc(REGISTRY_FILE_CEILING_BYTES + 1, 0x46);
  const overCeilingTar = await buildSyntheticTarball(root, "over-ceiling", { "backend.js": overCeilingBuf, "manifest.json": manifest });
  const overCeilingExFile = join(root, "over-ceiling-exception.json");
  await writeFile(
    overCeilingExFile,
    JSON.stringify(
      makeSyntheticException(overCeilingBuf.byteLength, sha256Hex(overCeilingBuf), {
        extraBytes: 8_193,
        emergencyCapacityRemainingBytes: 0,
      }),
    ),
  );
  const overCeilingRes = runCheckBundleCli(["--tarball", overCeilingTar, "--exception", overCeilingExFile]);
  assert.equal(overCeilingRes.status, 1);
  assert.match(overCeilingRes.stderr, /cannot be overridden even with approval/);

  // 5. Over aggregate file count fails via CLI
  const tooManyFiles = { "backend.js": Buffer.alloc(1_024, 0x47), "manifest.json": manifest };
  for (let i = 0; i < 19; i++) tooManyFiles[`f-${i}.txt`] = "x";
  const tooManyTar = await buildSyntheticTarball(root, "too-many", tooManyFiles);
  const tooManyRes = runCheckBundleCli(["--tarball", tooManyTar]);
  assert.equal(tooManyRes.status, 1);
  assert.match(tooManyRes.stderr, /contains 21 files, exceeds EmDash Registry maximum of 20/);
});

const SYNTHETIC_WITHIN_TARGET_BYTES = 120_000;
const SYNTHETIC_RESERVE_BYTES = 124_000;

function syntheticPluginSource(pad) {
  return [
    `const m = ["Manage stock is coming soon and cannot be turned on.", "on-backorder", "checkout/addons/start", "Invalid add-on answer", "${pad}"];`,
    "const h = () => ({ m });",
    "export default {",
    "  routes: {",
    '    admin: { public: false, permission: "plugins:manage", handler: h },',
    '    "product-panel": { public: false, permission: "plugins:manage", handler: h },',
    '    "product-media-panel": { public: false, permission: "plugins:manage", handler: h },',
    '    health: { public: true, methods: ["GET"], handler: h },',
    "  },",
    "};",
    "",
  ].join("\n");
}

let cachedSyntheticBaseBytes = null;

async function stageSyntheticBuildFixture(t, { version, targetBytes, padChar = "x", firstChar = padChar }) {
  const pkg = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8"));
  const manifest = JSON.parse(await readFile(join(repositoryRoot, "emdash-plugin.jsonc"), "utf8"));
  const effectiveVersion = version ?? pkg.version.split("-")[0];
  const selector = effectiveSelector(`${manifest.slug}@${effectiveVersion}`);
  assert.ok(selector, `expected valid selector for ${manifest.slug}@${effectiveVersion}`);
  const effectivePlugin = selector.slice(0, selector.lastIndexOf("@"));

  const dir = await mkdtemp(join(tmpdir(), "commerce-workflow-fixture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stageDir = join(dir, ".tmp/sandbox-source");
  await mkdir(join(stageDir, "src"), { recursive: true });
  await mkdir(join(stageDir, "bundled"), { recursive: true });

  const pkgSource = `${JSON.stringify({ ...pkg, version: effectiveVersion }, null, 2)}\n`;
  const manifestData = manifest.version !== undefined ? { ...manifest, version: effectiveVersion } : manifest;
  const manifestSource = `${JSON.stringify(manifestData, null, 2)}\n`;
  for (const base of [dir, stageDir]) {
    await writeFile(join(base, "package.json"), pkgSource);
    await writeFile(join(base, "emdash-plugin.jsonc"), manifestSource);
  }
  await stageRegistryListing(repositoryRoot, stageDir);

  const buildExact = async (bytes, fillChar = "x", leadChar = fillChar) => {
    if (cachedSyntheticBaseBytes === null) {
      const zeroSrc = syntheticPluginSource("");
      await writeFile(join(stageDir, "src/plugin.ts"), zeroSrc);
      await buildPlugin({ dir: stageDir, outDir: join(dir, "dist/sandbox") });
      cachedSyntheticBaseBytes = (await readFile(join(dir, "dist/sandbox/plugin.mjs"))).byteLength;
    }
    const padLen = bytes - cachedSyntheticBaseBytes;
    assert.ok(padLen >= 0, `targetBytes ${bytes} must be >= synthetic base ${cachedSyntheticBaseBytes}`);
    const pad = padLen === 0 ? "" : `${leadChar}${fillChar.repeat(padLen - 1)}`;
    const source = syntheticPluginSource(pad);
    await writeFile(join(stageDir, "src/plugin.ts"), source);
    await writeFile(join(stageDir, "bundled/plugin.js"), source);
    await buildPlugin({ dir: stageDir, outDir: join(dir, "dist/sandbox") });
    const builtBuf = await readFile(join(dir, "dist/sandbox/plugin.mjs"));
    assert.equal(builtBuf.byteLength, bytes, `expected exact synthetic backend size ${bytes}, got ${builtBuf.byteLength}`);
    return { buffer: builtBuf, bytes: builtBuf.byteLength, sha256: sha256Hex(builtBuf) };
  };

  const built = await buildExact(targetBytes, padChar, firstChar);
  return {
    dir,
    selector,
    plugin: effectivePlugin,
    manifestSlug: manifest.slug,
    release: effectiveVersion,
    ...built,
    rebuild: buildExact,
  };
}

test("default CI registry-bundle check emits numeric signed delta against the named first-pilot baseline, both margins, and artifact bytes without extra flags", async t => {
  const pkg = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8"));
  const manifest = JSON.parse(await readFile(join(repositoryRoot, "emdash-plugin.jsonc"), "utf8"));
  const stableVersion = pkg.version.split("-")[0];
  assert.match(pkg.scripts["build:sandbox"], /&& node scripts\/check-registry-bundle\.mjs$/);

  const releaseShapes = [
    { kind: "stable", version: stableVersion, slug: manifest.slug },
    { kind: "beta", version: `${stableVersion}-beta.0`, slug: `${manifest.slug}${BETA_SLUG_SUFFIX}` },
  ];

  // Deterministic within-target synthetic prebundle (120,000 B) independent of actual checkout bytes or active approvals.
  for (const shape of releaseShapes) {
    const fixture = await stageSyntheticBuildFixture(t, {
      version: shape.version,
      targetBytes: SYNTHETIC_WITHIN_TARGET_BYTES,
    });
    assert.equal(fixture.plugin, shape.slug);
    const defaultRun = runCheckBundleCli([], { cwd: fixture.dir });
    assert.equal(defaultRun.status, 0, `${shape.kind}: ${defaultRun.stderr}`);
    assert.match(defaultRun.stdout, /registry_bundle=pass status=within-target/);
    assert.match(
      defaultRun.stdout,
      new RegExp(`plugin=${shape.slug} release=${shape.version.replaceAll(".", "\\.")} artifact=backend\\.js`),
    );
    assert.match(defaultRun.stdout, /worker_artifact=dist\/sandbox\/plugin\.mjs worker_bytes=120000/);
    assert.match(defaultRun.stdout, /backend_bytes=120000/);
    assert.match(defaultRun.stdout, /baseline_name=commerce-pilot-cb3e632b baseline_bytes=122879 delta_bytes=-2879/);
    assert.match(defaultRun.stdout, /internal_budget_bytes=122880 internal_budget_remaining_bytes=2880/);
    assert.match(defaultRun.stdout, /registry_ceiling_bytes=131072 registry_capacity_remaining_bytes=11072/);
    assert.match(defaultRun.stdout, /exception_applied=false/);

    // Explicit override via flag or env replaces the default first-pilot baseline
    const flagOverride = runCheckBundleCli(["--baseline-bytes", "119000"], { cwd: fixture.dir });
    assert.equal(flagOverride.status, 0, flagOverride.stderr);
    assert.match(flagOverride.stdout, /baseline_name=override baseline_bytes=119000 delta_bytes=\+1000/);

    const envOverride = runCheckBundleCli([], { cwd: fixture.dir, env: { [BASELINE_BYTES_ENV]: "125000" } });
    assert.equal(envOverride.status, 0, envOverride.stderr);
    assert.match(envOverride.stdout, /baseline_name=override baseline_bytes=125000 delta_bytes=-5000/);
  }
});

test("single optional exact-artifact approval reaches normal build, release preparation, registry-build verification, and checkout benchmark for stable and beta packages while rejecting missing, wrong-selector, expired, mismatched, same-size mutated, and over-ceiling artifacts", async t => {
  const pkg = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8"));
  const manifest = JSON.parse(await readFile(join(repositoryRoot, "emdash-plugin.jsonc"), "utf8"));
  const stableVersion = pkg.version.split("-")[0];
  const betaSlug = `${manifest.slug}${BETA_SLUG_SUFFIX}`;
  const releaseShapes = [
    {
      kind: "stable",
      version: stableVersion,
      expectedPlugin: manifest.slug,
      wrongPlugin: betaSlug,
      wrongSelector: `${betaSlug}@${stableVersion}`,
    },
    {
      kind: "beta",
      version: `${stableVersion}-beta.0`,
      expectedPlugin: betaSlug,
      wrongPlugin: manifest.slug,
      wrongSelector: `${manifest.slug}@${stableVersion}-beta.0`,
    },
  ];

  const runRegistryBuildTests = (cwd, env = {}) => {
    const runEnv = { ...process.env, ...env };
    delete runEnv.NODE_TEST_CONTEXT;
    if (!(RESERVE_EXCEPTION_ENV in env)) delete runEnv[RESERVE_EXCEPTION_ENV];
    if (!(BASELINE_BYTES_ENV in env)) delete runEnv[BASELINE_BYTES_ENV];
    try {
      const stdout = execFileSync(
        process.execPath,
        ["--test", join(repositoryRoot, "tests/registry-build.test.mjs")],
        { cwd, env: runEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      return { status: 0, stdout, stderr: "" };
    } catch (error) {
      return {
        status: error.status ?? 1,
        stdout: error.stdout?.toString() ?? "",
        stderr: error.stderr?.toString() ?? "",
      };
    }
  };

  for (const shape of releaseShapes) {
    // A. Default within-target synthetic build (120,000 B) passes all four consumers without any approval
    const defaultFixture = await stageSyntheticBuildFixture(t, {
      version: shape.version,
      targetBytes: SYNTHETIC_WITHIN_TARGET_BYTES,
    });
    assert.equal(defaultFixture.selector, `${shape.expectedPlugin}@${shape.version}`);
    assert.equal(defaultFixture.plugin, shape.expectedPlugin);

    const defaultBuild = runCheckBundleCli([], { cwd: defaultFixture.dir });
    assert.equal(defaultBuild.status, 0, `${shape.kind} default build: ${defaultBuild.stderr}`);
    assert.match(defaultBuild.stdout, /registry_bundle=pass status=within-target/);
    assert.match(defaultBuild.stdout, /exception_applied=false/);

    const defaultRelease = runNodeScript("scripts/prepare-emdash-release.mjs", [defaultFixture.selector], { cwd: defaultFixture.dir });
    assert.equal(defaultRelease.status, 0, `${shape.kind} default release: ${defaultRelease.stderr}`);
    assert.match(defaultRelease.stdout, /status=within-target/);
    assert.match(defaultRelease.stdout, /exception_applied=false/);

    const defaultRegTests = runRegistryBuildTests(defaultFixture.dir);
    assert.equal(defaultRegTests.status, 0, `${shape.kind} default registry-build: ${defaultRegTests.stdout}\n${defaultRegTests.stderr}`);

    const defaultBench = runNodeScript("scripts/bench-checkout-experience.mjs", ["--verify"], { cwd: defaultFixture.dir });
    assert.equal(defaultBench.status, 0, `${shape.kind} default bench: ${defaultBench.stderr}`);
    assert.match(defaultBench.stdout, /BENCH_VERIFY=PASS status=within-target/);
    assert.match(defaultBench.stdout, /backend_bytes=120000/);
    assert.match(defaultBench.stdout, /exception_applied=false/);

    // B. Valid exact 124,000-byte synthetic reserve build scoped to resulting identity
    const fixture = await stageSyntheticBuildFixture(t, {
      version: shape.version,
      targetBytes: SYNTHETIC_RESERVE_BYTES,
    });
    const { dir, selector } = fixture;
    assert.equal(fixture.bytes, 124_000);
    assert.equal(fixture.plugin, shape.expectedPlugin);

    const validApprovalPath = join(dir, "valid-approval.json");
    await writeFile(
      validApprovalPath,
      JSON.stringify(makeSyntheticException(fixture.bytes, fixture.sha256, {
        plugin: fixture.plugin,
        release: fixture.release,
      })),
    );
    const expiredApprovalPath = join(dir, "expired-approval.json");
    await writeFile(
      expiredApprovalPath,
      JSON.stringify(makeSyntheticException(fixture.bytes, fixture.sha256, {
        plugin: fixture.plugin,
        release: fixture.release,
        recoveryBy: isoDateOffset(-1),
      })),
    );
    const wrongPluginApprovalPath = join(dir, "wrong-plugin-approval.json");
    await writeFile(
      wrongPluginApprovalPath,
      JSON.stringify(makeSyntheticException(fixture.bytes, fixture.sha256, {
        plugin: shape.wrongPlugin,
        release: fixture.release,
      })),
    );
    const wrongReleaseApprovalPath = join(dir, "wrong-release-approval.json");
    await writeFile(
      wrongReleaseApprovalPath,
      JSON.stringify(makeSyntheticException(fixture.bytes, fixture.sha256, {
        plugin: fixture.plugin,
        release: "0.0.1",
      })),
    );

    // 1. Normal build check (scripts/check-registry-bundle.mjs)
    assert.equal(runCheckBundleCli([], { cwd: dir }).status, 1);
    const buildExpired = runCheckBundleCli([], { cwd: dir, env: { [RESERVE_EXCEPTION_ENV]: expiredApprovalPath } });
    assert.equal(buildExpired.status, 1);
    assert.match(buildExpired.stderr, /expired on/);
    const buildWrongPlugin = runCheckBundleCli([], { cwd: dir, env: { [RESERVE_EXCEPTION_ENV]: wrongPluginApprovalPath } });
    assert.equal(buildWrongPlugin.status, 1);
    assert.match(buildWrongPlugin.stderr, new RegExp(`plugin "${shape.wrongPlugin}" does not match "${shape.expectedPlugin}"`));
    const buildWrongRelease = runCheckBundleCli([], { cwd: dir, env: { [RESERVE_EXCEPTION_ENV]: wrongReleaseApprovalPath } });
    assert.equal(buildWrongRelease.status, 1);
    assert.match(buildWrongRelease.stderr, /release "0\.0\.1" does not match/);

    const buildApproved = runCheckBundleCli([], { cwd: dir, env: { [RESERVE_EXCEPTION_ENV]: validApprovalPath } });
    assert.equal(buildApproved.status, 0, `${shape.kind} buildApproved: ${buildApproved.stderr}`);
    assert.match(buildApproved.stdout, /registry_bundle=pass status=approved-reserve-exception/);
    assert.match(
      buildApproved.stdout,
      new RegExp(`plugin=${shape.expectedPlugin} release=${shape.version.replaceAll(".", "\\.")} artifact=backend\\.js`),
    );
    assert.match(buildApproved.stdout, /backend_bytes=124000/);
    assert.match(buildApproved.stdout, /baseline_name=commerce-pilot-cb3e632b baseline_bytes=122879 delta_bytes=\+1121/);
    assert.match(buildApproved.stdout, /internal_budget_bytes=122880 internal_budget_remaining_bytes=-1120/);
    assert.match(buildApproved.stdout, /registry_ceiling_bytes=131072 registry_capacity_remaining_bytes=7072/);
    assert.match(buildApproved.stdout, /exception_applied=true/);

    // 2. Release preparation (scripts/prepare-emdash-release.mjs) with the same single approval input
    const wrongSelectorRes = runNodeScript("scripts/prepare-emdash-release.mjs", [shape.wrongSelector], {
      cwd: dir,
      env: { [RESERVE_EXCEPTION_ENV]: validApprovalPath },
    });
    assert.equal(wrongSelectorRes.status, 1);
    assert.match(wrongSelectorRes.stderr, /Release selector must match/);

    assert.equal(runNodeScript("scripts/prepare-emdash-release.mjs", [selector], { cwd: dir }).status, 1);
    assert.equal(
      runNodeScript("scripts/prepare-emdash-release.mjs", [selector], { cwd: dir, env: { [RESERVE_EXCEPTION_ENV]: expiredApprovalPath } }).status,
      1,
    );
    assert.equal(
      runNodeScript("scripts/prepare-emdash-release.mjs", [selector], { cwd: dir, env: { [RESERVE_EXCEPTION_ENV]: wrongPluginApprovalPath } }).status,
      1,
    );
    assert.equal(
      runNodeScript("scripts/prepare-emdash-release.mjs", [selector], { cwd: dir, env: { [RESERVE_EXCEPTION_ENV]: wrongReleaseApprovalPath } }).status,
      1,
    );

    const releaseApproved = runNodeScript("scripts/prepare-emdash-release.mjs", [selector], {
      cwd: dir,
      env: { [RESERVE_EXCEPTION_ENV]: validApprovalPath },
    });
    assert.equal(releaseApproved.status, 0, `${shape.kind} releaseApproved: ${releaseApproved.stderr}`);
    assert.match(releaseApproved.stdout, /status=approved-reserve-exception/);
    assert.match(releaseApproved.stdout, new RegExp(`plugin=${shape.expectedPlugin}`));
    assert.match(releaseApproved.stdout, /backend_bytes=124000/);
    assert.match(releaseApproved.stdout, /exception_applied=true/);

    const archivePath = join(dir, ".emdash-release", `${shape.expectedPlugin}-${shape.version}.tar.gz`);
    const preparedManifest = JSON.parse(execFileSync("tar", ["-xOf", archivePath, "manifest.json"], { encoding: "utf8" }));
    const preparedBackend = execFileSync("tar", ["-xOf", archivePath, "backend.js"]);
    assert.equal(preparedManifest.id, shape.expectedPlugin);
    assert.equal(preparedManifest.version, shape.version);
    assert.equal(preparedBackend.byteLength, 124_000);
    assert.equal(sha256Hex(preparedBackend), fixture.sha256);

    // 3. Registry-build verification suite (tests/registry-build.test.mjs) with the same single approval input
    assert.equal(runRegistryBuildTests(dir).status, 1);
    assert.equal(runRegistryBuildTests(dir, { [RESERVE_EXCEPTION_ENV]: expiredApprovalPath }).status, 1);
    assert.equal(runRegistryBuildTests(dir, { [RESERVE_EXCEPTION_ENV]: wrongPluginApprovalPath }).status, 1);
    assert.equal(runRegistryBuildTests(dir, { [RESERVE_EXCEPTION_ENV]: wrongReleaseApprovalPath }).status, 1);
    const regTestsApproved = runRegistryBuildTests(dir, { [RESERVE_EXCEPTION_ENV]: validApprovalPath });
    assert.equal(regTestsApproved.status, 0, `${shape.kind} registry-build: ${regTestsApproved.stdout}\n${regTestsApproved.stderr}`);

    // 4. Checkout benchmark (default + --verify) with the same single approval input
    assert.equal(runNodeScript("scripts/bench-checkout-experience.mjs", ["--verify"], { cwd: dir }).status, 1);
    assert.equal(
      runNodeScript("scripts/bench-checkout-experience.mjs", ["--verify"], { cwd: dir, env: { [RESERVE_EXCEPTION_ENV]: expiredApprovalPath } }).status,
      1,
    );
    assert.equal(
      runNodeScript("scripts/bench-checkout-experience.mjs", ["--verify"], { cwd: dir, env: { [RESERVE_EXCEPTION_ENV]: wrongPluginApprovalPath } }).status,
      1,
    );
    const benchVerifyApproved = runNodeScript("scripts/bench-checkout-experience.mjs", ["--verify"], {
      cwd: dir,
      env: { [RESERVE_EXCEPTION_ENV]: validApprovalPath },
    });
    assert.equal(benchVerifyApproved.status, 0, `${shape.kind} benchVerify: ${benchVerifyApproved.stderr}`);
    assert.match(benchVerifyApproved.stdout, /BENCH_VERIFY=PASS status=approved-reserve-exception/);
    assert.match(benchVerifyApproved.stdout, /backend_bytes=124000/);
    assert.match(benchVerifyApproved.stdout, /baseline_name=commerce-pilot-cb3e632b baseline_backend_bytes=122879 delta_backend_bytes=\+1121/);
    assert.match(benchVerifyApproved.stdout, /internal_budget_bytes=122880 internal_budget_remaining_bytes=-1120/);
    assert.match(benchVerifyApproved.stdout, /registry_ceiling_bytes=131072 registry_capacity_remaining_bytes=7072/);
    assert.match(benchVerifyApproved.stdout, /exception_applied=true/);

    const benchMetricApproved = runNodeScript("scripts/bench-checkout-experience.mjs", [], {
      cwd: dir,
      env: { [RESERVE_EXCEPTION_ENV]: validApprovalPath },
    });
    assert.equal(benchMetricApproved.status, 0, `${shape.kind} benchMetric: ${benchMetricApproved.stderr}`);
    assert.match(benchMetricApproved.stdout, /METRIC status=approved-reserve-exception/);
    assert.match(benchMetricApproved.stdout, /METRIC backend_bytes=124000/);
    assert.match(benchMetricApproved.stdout, /METRIC baseline_name=commerce-pilot-cb3e632b/);
    assert.match(benchMetricApproved.stdout, /METRIC delta_backend_bytes=\+1121/);
    assert.match(benchMetricApproved.stdout, /METRIC exception_applied=true/);

    // 5. Identity tampering in extracted manifest.json is rejected even with valid approval
    const extractedManifestPath = join(dir, ".tmp/registry-bundle/extracted/manifest.json");
    const extractedManifestRaw = await readFile(extractedManifestPath, "utf8");
    const tamperedManifest = { ...JSON.parse(extractedManifestRaw), id: "other-plugin" };
    await writeFile(extractedManifestPath, JSON.stringify(tamperedManifest));
    const tamperedBench = runNodeScript("scripts/bench-checkout-experience.mjs", ["--verify"], {
      cwd: dir,
      env: { [RESERVE_EXCEPTION_ENV]: validApprovalPath },
    });
    assert.equal(tamperedBench.status, 1);
    assert.match(tamperedBench.stderr, /does not match emdash-plugin\.jsonc slug/);
    await writeFile(extractedManifestPath, extractedManifestRaw);

    // 6. Changed bytes at the EXACT SAME SIZE (124,000 B) invalidates the old approval across ALL FOUR consumers
    const mutated = await fixture.rebuild(SYNTHETIC_RESERVE_BYTES, "x", "y");
    assert.equal(mutated.bytes, fixture.bytes, "mutated build must preserve exact 124000 byte size");
    assert.notEqual(mutated.sha256, fixture.sha256, "mutated build must change SHA-256");

    const mutatedBuild = runCheckBundleCli([], { cwd: dir, env: { [RESERVE_EXCEPTION_ENV]: validApprovalPath } });
    assert.equal(mutatedBuild.status, 1);
    assert.match(mutatedBuild.stderr, /fresh review required/);

    const mutatedRelease = runNodeScript("scripts/prepare-emdash-release.mjs", [selector], {
      cwd: dir,
      env: { [RESERVE_EXCEPTION_ENV]: validApprovalPath },
    });
    assert.equal(mutatedRelease.status, 1);
    assert.match(mutatedRelease.stderr, /fresh review required/);

    await writeFile(join(dir, ".tmp/registry-bundle/extracted/backend.js"), mutated.buffer);
    const mutatedBench = runNodeScript("scripts/bench-checkout-experience.mjs", ["--verify"], {
      cwd: dir,
      env: { [RESERVE_EXCEPTION_ENV]: validApprovalPath },
    });
    assert.equal(mutatedBench.status, 1);
    assert.match(mutatedBench.stderr, /fresh review required/);
    assert.equal(runRegistryBuildTests(dir, { [RESERVE_EXCEPTION_ENV]: validApprovalPath }).status, 1);

    // 7. Hard upstream cap (131,073 B) fails in build check and release preparation even with a matching SHA-256 approval
    const overCeiling = await fixture.rebuild(REGISTRY_FILE_CEILING_BYTES + 1, "z");
    const overCeilingApprovalPath = join(dir, "over-ceiling-approval.json");
    await writeFile(
      overCeilingApprovalPath,
      JSON.stringify(makeSyntheticException(overCeiling.bytes, overCeiling.sha256, {
        plugin: fixture.plugin,
        release: fixture.release,
        emergencyCapacityRemainingBytes: 0,
      })),
    );
    const overCeilingBuild = runCheckBundleCli([], { cwd: dir, env: { [RESERVE_EXCEPTION_ENV]: overCeilingApprovalPath } });
    assert.equal(overCeilingBuild.status, 1);
    assert.match(overCeilingBuild.stderr, /131073|131,?072|128\s*KiB|exceeds/i);
    const overCeilingRelease = runNodeScript("scripts/prepare-emdash-release.mjs", [selector], {
      cwd: dir,
      env: { [RESERVE_EXCEPTION_ENV]: overCeilingApprovalPath },
    });
    assert.equal(overCeilingRelease.status, 1);
    assert.match(overCeilingRelease.stderr, /131073|131,?072|128\s*KiB|exceeds/i);
  }
});

const requiredPublicFiles = [
  ".gitattributes",
  ".npmrc",
  ".gitignore",
  "AGENTS.md",
  "CLAUDE.md",
  "FEATURE_MAP.md",
  "LICENSE",
  "README.md",
  "bin/verify-commerce",
  "CHANGELOG.md",
  "docs/RELEASING.md",
  ".changeset/config.json",
  "emdash-plugin.jsonc",
];

const requiredPublicManifest = {
  name: "@dinkuskit/commerce",
  version: "0.2.0",
  license: "MIT",
  repository: {
    type: "git",
    url: "git+https://github.com/dinkuskit/commerce.git",
  },
  files: ["dist", "emdash-plugin.jsonc", "cli"],
  peerDependencies: {
    emdash: "1.8.0",
  },
  dinkuskit: {
    emdashCompatibility: {
      apiPeer: "1.8.0",
      nodeEngine: ">=24.15.0 <25",
      packageIntegrity: "sha512-gJ0l7F3pnDUyShwik/nYrrEChdWM0Vc2bqn1xkPcKlfp5LjXcFqwMSVTxgp1/zkn1GAz8BCu5atOpQIpz+olqA==",
      mountedSitePilot: "private",
      requiredSourceVisibility: "public",
      requiredSourceRepository: "https://github.com/emdash-cms/emdash",
      stockReleaseBehavior: "fail-closed",
      stableReleaseExit: "repin-and-rerun-compatibility-proof",
    },
  },
};

async function writeFileAt(root, relativePath, contents) {
  const absolute = join(root, relativePath);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, contents);
}

async function withSyntheticPublicRoot(extraFiles, run) {
  const root = await mkdtemp(join(tmpdir(), "commerce-repo-contract-"));
  try {
    for (const path of requiredPublicFiles) {
      await writeFileAt(
        root,
        path,
        path === ".npmrc"
          ? "engine-strict=true\n"
          : path === "emdash-plugin.jsonc"
            ? '{"version": "0.2.0"}\n'
            : "public-audit fixture\n",
      );
    }
    await writeFileAt(root, "package.json", `${JSON.stringify(requiredPublicManifest, null, 2)}\n`);
    for (const [path, contents] of Object.entries(extraFiles)) {
      await writeFileAt(root, path, contents);
    }
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the committed scaffold satisfies the public repository contract", async () => {
  assert.deepEqual(await auditRepository(repositoryRoot), []);
});

test("ignored GrillTrack work and build or browser output stay outside the public audit", async () => {
  await withSyntheticPublicRoot(
    {
      ".grilltrack/work/plans/note.txt": "ignored work fixture\n",
      ".grilltrack/work/runs/note.txt": "ignored work fixture\n",
      "dist/.env": "PUBLIC_AUDIT_SENTINEL\n",
      "dist/out.sql": "-- build fixture\n",
      ".tmp/sandbox-proof/browser.png": "browser-output-sentinel\n",
    },
    async (root) => {
      assert.deepEqual(await auditRepository(root), []);
    },
  );
});

test("forbidden public paths outside working output remain rejected", async () => {
  await withSyntheticPublicRoot(
    {
      ".grilltrack/proof/fixture.sql": "-- public-audit fixture\n",
      "src/.env": "PUBLIC_AUDIT_SENTINEL\n",
      "src/.npmrc": "registry=https://registry.example.invalid\n",
    },
    async (root) => {
      const findings = await auditRepository(root);
      assert.ok(findings.includes("forbidden SQL path: .grilltrack/proof/fixture.sql"));
      assert.ok(findings.includes("forbidden public path: src/.env"));
      assert.ok(findings.includes("forbidden public path: src/.npmrc"));
    },
  );
});

test("only the root npm config with the exact engine guard is public", async () => {
  await withSyntheticPublicRoot(
    { ".npmrc": "registry=https://registry.example.invalid\n" },
    async (root) => {
      const findings = await auditRepository(root);
      assert.ok(findings.includes("root .npmrc must contain only engine-strict=true"));
    },
  );
});

test("plugin manifest version drift and crossing the 1.0.0 gate are rejected", async () => {
  await withSyntheticPublicRoot(
    { "emdash-plugin.jsonc": '{"version": "0.3.0"}\n' },
    async (root) => {
      const findings = await auditRepository(root);
      assert.ok(findings.includes("emdash-plugin.jsonc version must match package.json version"));
    },
  );
  await withSyntheticPublicRoot(
    {
      "package.json": `${JSON.stringify({ ...requiredPublicManifest, version: "1.0.0" }, null, 2)}\n`,
      "emdash-plugin.jsonc": '{"version": "1.0.0"}\n',
    },
    async (root) => {
      const findings = await auditRepository(root);
      assert.ok(findings.includes("package version must stay on 0.x until the 1.0.0 gate"));
    },
  );
});
