import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  EMERGENCY_RESERVE_BYTES,
  INTERNAL_TARGET_BYTES,
  REGISTRY_FILE_CEILING_BYTES,
  REGISTRY_FILE_COUNT_CEILING,
  REGISTRY_TOTAL_CEILING_BYTES,
  auditRepository,
  checkWorkerBundle,
  evaluateArtifactBudget,
  evaluateRegistryBundle,
  releaseBudget,
  repositoryRoot,
  workerBudget,
} from "../scripts/repo-contract.mjs";

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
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
    recoveryBy: "2027-01-15",
    reference: "synthetic-fixture-only",
    ...overrides,
  };
}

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

function runCheckBundleCli(args) {
  const script = join(repositoryRoot, "scripts/check-registry-bundle.mjs");
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      cwd: repositoryRoot,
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
  assert.match(checkScript, /worker_artifact=/);
  assert.match(checkScript, /inspectRegistryTarball\(/);
  assert.match(checkScript, /internal_budget_remaining_bytes=/);
  assert.match(checkScript, /registry_capacity_remaining_bytes=/);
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

  // Narrowly approved synthetic exception inside the 8 KiB reserve
  const reserveBuf = Buffer.alloc(124_000, 0x64);
  const reserveSha = sha256Hex(reserveBuf);
  const validException = makeSyntheticException(reserveBuf.byteLength, reserveSha);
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

test("check-registry-bundle CLI exercises synthetic packaged tarballs across normal, boundary, exception, and upstream failure cases", async t => {
  const root = await mkdtemp(join(tmpdir(), "commerce-tarball-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = JSON.stringify({ id: "dinkus-commerce", version: "0.10.0", storage: { checkout_carts: {} } });

  // 1. Normal tarball with baseline delta
  const normalBuf = Buffer.alloc(119_445, 0x41);
  const normalTar = await buildSyntheticTarball(root, "normal", { "backend.js": normalBuf, "manifest.json": manifest });
  const normalRes = runCheckBundleCli(["--tarball", normalTar, "--baseline-bytes", "119000", "--json"]);
  assert.equal(normalRes.status, 0, normalRes.stderr);
  const normalJson = JSON.parse(normalRes.stdout);
  assert.equal(normalJson.ok, true);
  assert.equal(normalJson.status, "within-target");
  assert.equal(normalJson.bytes, 119_445);
  assert.equal(normalJson.deltaBytes, 445);
  assert.equal(normalJson.internalBudgetRemainingBytes, 3_435);
  assert.equal(normalJson.registryCapacityRemainingBytes, 11_627);
  assert.equal(normalJson.bundleFileCount, 2);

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

  // 3. Narrowly approved synthetic exception passes, expired fails, mutated artifact fails
  const reserveBuf = Buffer.alloc(124_000, 0x43);
  const reserveTar = await buildSyntheticTarball(root, "reserve", { "backend.js": reserveBuf, "manifest.json": manifest });
  const exceptionFile = join(root, "exception.json");
  await writeFile(exceptionFile, JSON.stringify(makeSyntheticException(reserveBuf.byteLength, sha256Hex(reserveBuf))));

  const approvedRes = runCheckBundleCli(["--tarball", reserveTar, "--exception", exceptionFile, "--now", "2026-12-28", "--json"]);
  assert.equal(approvedRes.status, 0, approvedRes.stderr);
  const approvedJson = JSON.parse(approvedRes.stdout);
  assert.equal(approvedJson.status, "approved-reserve-exception");
  assert.equal(approvedJson.exceptionApplied, true);
  assert.equal(approvedJson.internalBudgetRemainingBytes, -1_120);
  assert.equal(approvedJson.registryCapacityRemainingBytes, 7_072);

  const expiredRes = runCheckBundleCli(["--tarball", reserveTar, "--exception", exceptionFile, "--now", "2027-01-16"]);
  assert.equal(expiredRes.status, 1);
  assert.match(expiredRes.stderr, /expired on 2027-01-15/);

  const mutatedTar = await buildSyntheticTarball(root, "reserve-mutated", {
    "backend.js": Buffer.alloc(124_000, 0x44),
    "manifest.json": manifest,
  });
  const mutatedRes = runCheckBundleCli(["--tarball", mutatedTar, "--exception", exceptionFile, "--now", "2026-12-28"]);
  assert.equal(mutatedRes.status, 1);
  assert.match(mutatedRes.stderr, /fresh review required/);

  // 4. Upstream ceiling boundary (131,072 B) passes only with scoped approval; 131,073 B fails even with approval
  const ceilingBuf = Buffer.alloc(REGISTRY_FILE_CEILING_BYTES, 0x45);
  const ceilingTar = await buildSyntheticTarball(root, "ceiling", { "backend.js": ceilingBuf, "manifest.json": manifest });
  const ceilingExFile = join(root, "ceiling-exception.json");
  await writeFile(ceilingExFile, JSON.stringify(makeSyntheticException(ceilingBuf.byteLength, sha256Hex(ceilingBuf))));
  assert.equal(runCheckBundleCli(["--tarball", ceilingTar]).status, 1);
  assert.equal(runCheckBundleCli(["--tarball", ceilingTar, "--exception", ceilingExFile, "--now", "2026-12-28"]).status, 0);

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
  const overCeilingRes = runCheckBundleCli(["--tarball", overCeilingTar, "--exception", overCeilingExFile, "--now", "2026-12-28"]);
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
