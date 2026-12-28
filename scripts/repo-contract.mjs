import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const repositoryRoot = join(here, "..");

// EmDash Registry decompressed bundle limits (RFC 0001 / @emdash-cms/plugin-cli).
export const REGISTRY_FILE_CEILING_BYTES = 128 * 1024;
export const REGISTRY_TOTAL_CEILING_BYTES = 256 * 1024;
export const REGISTRY_FILE_COUNT_CEILING = 20;

// Commerce's own internal target for packaged backend.js: 120 KiB, preserving an 8 KiB emergency reserve below EmDash's 128 KiB per-file ceiling.
export const INTERNAL_TARGET_BYTES = 122_880;
export const EMERGENCY_RESERVE_BYTES = REGISTRY_FILE_CEILING_BYTES - INTERNAL_TARGET_BYTES;

// Preserved aliases used by existing checks and tests.
export const workerBudget = REGISTRY_FILE_CEILING_BYTES;
export const releaseBudget = INTERNAL_TARGET_BYTES;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BLANKET_TOKENS = new Set([
  "*",
  "**",
  "all",
  "any",
  "blanket",
  "forever",
  "n/a",
  "none",
  "override",
  "permanent",
  "tbd",
  "todo",
  "unlimited",
]);
const ALLOWED_EXCEPTION_KEYS = new Set([
  "plugin",
  "release",
  "artifact",
  "artifactSha256",
  "extraBytes",
  "emergencyCapacityRemainingBytes",
  "merchantBenefit",
  "alternativesTried",
  "approvingMaintainer",
  "recoveryOwner",
  "recoveryBy",
  "reference",
]);

function parseIsoCalendarDate(value) {
  if (typeof value !== "string") return null;
  const match = ISO_DATE.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function resolveEvaluationDate(now) {
  if (now === undefined || now === null) return new Date().toISOString().slice(0, 10);
  if (now instanceof Date) {
    if (Number.isNaN(now.getTime())) throw new Error("Invalid evaluation date");
    return now.toISOString().slice(0, 10);
  }
  const parsed = parseIsoCalendarDate(now);
  if (!parsed) throw new Error(`Invalid evaluation date "${now}"; expected YYYY-MM-DD`);
  return parsed;
}

function isDisallowedBlanketText(value) {
  const normalized = value.trim().toLowerCase();
  return !normalized || BLANKET_TOKENS.has(normalized) || normalized.includes("*");
}

function requireScopedString(exception, field, errors) {
  const value = exception[field];
  if (typeof value !== "string" || isDisallowedBlanketText(value)) {
    errors.push(`reserve exception field "${field}" must be a specific non-empty value (no wildcards or blanket overrides)`);
    return null;
  }
  return value.trim();
}

export function validateReserveException(
  exception,
  {
    plugin,
    release,
    artifact,
    actualBytes,
    actualSha256,
    now,
    targetBytes = INTERNAL_TARGET_BYTES,
    registryCeilingBytes = REGISTRY_FILE_CEILING_BYTES,
  },
) {
  const errors = [];
  if (!exception || typeof exception !== "object" || Array.isArray(exception)) {
    return { ok: false, errors: ["reserve exception must be a JSON object"] };
  }

  for (const key of Object.keys(exception)) {
    if (!ALLOWED_EXCEPTION_KEYS.has(key)) {
      errors.push(`reserve exception contains disallowed or unknown field "${key}" (no permanent or blanket overrides)`);
    }
  }

  const exPlugin = requireScopedString(exception, "plugin", errors);
  const exRelease = requireScopedString(exception, "release", errors);
  const exArtifact = requireScopedString(exception, "artifact", errors);
  const exBenefit = requireScopedString(exception, "merchantBenefit", errors);
  const exApprover = requireScopedString(exception, "approvingMaintainer", errors);
  const exRecoveryOwner = requireScopedString(exception, "recoveryOwner", errors);

  if (exception.reference !== undefined) {
    requireScopedString(exception, "reference", errors);
  }

  if (!plugin || typeof plugin !== "string") {
    errors.push("cannot evaluate reserve exception without a measured plugin identity");
  } else if (exPlugin !== null && exPlugin !== plugin) {
    errors.push(`reserve exception plugin "${exPlugin}" does not match "${plugin}"`);
  }
  if (!release || typeof release !== "string") {
    errors.push("cannot evaluate reserve exception without a measured release version");
  } else if (exRelease !== null && exRelease !== release) {
    errors.push(`reserve exception release "${exRelease}" does not match "${release}"`);
  }
  if (!artifact || typeof artifact !== "string") {
    errors.push("cannot evaluate reserve exception without a measured artifact name");
  } else if (exArtifact !== null && exArtifact !== artifact) {
    errors.push(`reserve exception artifact "${exArtifact}" does not match "${artifact}"`);
  }

  const exSha = typeof exception.artifactSha256 === "string" ? exception.artifactSha256.trim() : "";
  if (!actualSha256 || !SHA256_HEX.test(actualSha256)) {
    errors.push("cannot evaluate reserve exception without a measured artifact SHA-256 digest");
  } else if (!SHA256_HEX.test(exSha)) {
    errors.push('reserve exception field "artifactSha256" must be a 64-character lowercase hex SHA-256 digest');
  } else if (exSha !== actualSha256) {
    errors.push(`reserve exception artifactSha256 ${exSha} does not match measured artifact ${actualSha256} (artifact changed; fresh review required)`);
  }

  if (
    !Array.isArray(exception.alternativesTried) ||
    exception.alternativesTried.length === 0 ||
    exception.alternativesTried.some((entry) => typeof entry !== "string" || isDisallowedBlanketText(entry))
  ) {
    errors.push('reserve exception field "alternativesTried" must be a non-empty array of specific alternatives tried');
  }

  const reserveSize = registryCeilingBytes - targetBytes;
  const expectedExtra = actualBytes - targetBytes;
  const expectedRemaining = registryCeilingBytes - actualBytes;

  if (!Number.isSafeInteger(exception.extraBytes) || exception.extraBytes < 1 || exception.extraBytes > reserveSize) {
    errors.push(`reserve exception field "extraBytes" must be an integer in 1..${reserveSize}`);
  } else if (exception.extraBytes !== expectedExtra) {
    errors.push(`reserve exception extraBytes ${exception.extraBytes} does not match measured overage ${expectedExtra} bytes`);
  }

  if (
    !Number.isSafeInteger(exception.emergencyCapacityRemainingBytes) ||
    exception.emergencyCapacityRemainingBytes < 0 ||
    exception.emergencyCapacityRemainingBytes >= reserveSize
  ) {
    errors.push(`reserve exception field "emergencyCapacityRemainingBytes" must be an integer in 0..${reserveSize - 1}`);
  } else if (exception.emergencyCapacityRemainingBytes !== expectedRemaining) {
    errors.push(
      `reserve exception emergencyCapacityRemainingBytes ${exception.emergencyCapacityRemainingBytes} does not match remaining Registry capacity ${expectedRemaining} bytes`,
    );
  }

  const recoveryBy = parseIsoCalendarDate(exception.recoveryBy);
  if (!recoveryBy) {
    errors.push('reserve exception field "recoveryBy" must be a valid YYYY-MM-DD calendar date');
  } else {
    const evalDate = resolveEvaluationDate(now);
    if (recoveryBy < evalDate) {
      errors.push(`reserve exception expired on ${recoveryBy} (evaluated on ${evalDate})`);
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    summary: {
      plugin: exPlugin,
      release: exRelease,
      artifact: exArtifact,
      artifactSha256: exSha,
      extraBytes: exception.extraBytes,
      emergencyCapacityRemainingBytes: exception.emergencyCapacityRemainingBytes,
      merchantBenefit: exBenefit,
      alternativesTried: exception.alternativesTried.map((entry) => entry.trim()),
      approvingMaintainer: exApprover,
      recoveryOwner: exRecoveryOwner,
      recoveryBy,
      ...(exception.reference ? { reference: exception.reference.trim() } : {}),
    },
  };
}

export function evaluateArtifactBudget({
  artifact,
  bytes,
  sha256 = null,
  plugin = null,
  release = null,
  baselineBytes = null,
  exception = null,
  now,
  targetBytes = INTERNAL_TARGET_BYTES,
  registryCeilingBytes = REGISTRY_FILE_CEILING_BYTES,
}) {
  if (!Number.isSafeInteger(targetBytes) || !Number.isSafeInteger(registryCeilingBytes) || targetBytes <= 0 || targetBytes > registryCeilingBytes) {
    throw new Error(`Invalid budget bounds: target=${targetBytes}, ceiling=${registryCeilingBytes}`);
  }
  const hasBaseline = baselineBytes !== null && baselineBytes !== undefined;
  if (hasBaseline && (!Number.isSafeInteger(baselineBytes) || baselineBytes < 0)) {
    throw new Error(`Invalid baselineBytes: ${baselineBytes}`);
  }

  const emergencyReserveBytes = registryCeilingBytes - targetBytes;
  const internalBudgetRemainingBytes = Number.isSafeInteger(bytes) ? targetBytes - bytes : null;
  const registryCapacityRemainingBytes = Number.isSafeInteger(bytes) ? registryCeilingBytes - bytes : null;
  const deltaBytes = hasBaseline && Number.isSafeInteger(bytes) ? bytes - baselineBytes : null;

  const baseReport = {
    plugin,
    release,
    artifact,
    bytes,
    sha256,
    baselineBytes: hasBaseline ? baselineBytes : null,
    deltaBytes,
    internalBudgetBytes: targetBytes,
    internalBudgetRemainingBytes,
    registryCeilingBytes,
    registryCapacityRemainingBytes,
    emergencyReserveBytes,
    exceptionApplied: false,
    exceptionSummary: null,
  };

  if (!Number.isSafeInteger(bytes) || bytes < 1) {
    return {
      ...baseReport,
      ok: false,
      status: "failed",
      errors: [`${artifact}: bundle ${bytes} bytes, expected 1..${targetBytes}`],
    };
  }

  // Upstream Registry per-file ceiling is hard and cannot be overridden even with approval.
  if (bytes > registryCeilingBytes) {
    return {
      ...baseReport,
      ok: false,
      status: "failed",
      errors: [
        `${artifact}: ${bytes} bytes exceeds upstream EmDash Registry decompressed per-file ceiling of ${registryCeilingBytes} bytes by ${bytes - registryCeilingBytes} bytes (cannot be overridden even with approval)`,
      ],
    };
  }

  if (bytes <= targetBytes) {
    return {
      ...baseReport,
      ok: true,
      status: "within-target",
      errors: [],
    };
  }

  // bytes is in (targetBytes, registryCeilingBytes]: emergency reserve range.
  if (!exception) {
    return {
      ...baseReport,
      ok: false,
      status: "failed",
      errors: [
        `${artifact}: ${bytes} bytes exceeds internal target of ${targetBytes} bytes by ${bytes - targetBytes} bytes (${registryCeilingBytes - bytes} bytes below EmDash Registry ceiling ${registryCeilingBytes}); a scoped maintainer reserve exception is required`,
      ],
    };
  }

  const validation = validateReserveException(exception, {
    plugin,
    release,
    artifact,
    actualBytes: bytes,
    actualSha256: sha256,
    now,
    targetBytes,
    registryCeilingBytes,
  });

  if (!validation.ok) {
    return {
      ...baseReport,
      ok: false,
      status: "failed",
      errors: validation.errors,
    };
  }

  return {
    ...baseReport,
    ok: true,
    status: "approved-reserve-exception",
    exceptionApplied: true,
    exceptionSummary: validation.summary,
    errors: [],
  };
}

export function evaluateRegistryBundle({
  entries,
  primaryArtifact = "backend.js",
  plugin = null,
  release = null,
  baselineBytes = null,
  exception = null,
  now,
  targetBytes = INTERNAL_TARGET_BYTES,
  registryCeilingBytes = REGISTRY_FILE_CEILING_BYTES,
  registryTotalCeilingBytes = REGISTRY_TOTAL_CEILING_BYTES,
  registryFileCountCeiling = REGISTRY_FILE_COUNT_CEILING,
}) {
  if (!Array.isArray(entries)) {
    throw new Error("entries must be an array of { name, bytes, sha256? }");
  }

  const normalized = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const bundleFileCount = normalized.length;
  const bundleTotalBytes = normalized.reduce((sum, entry) => sum + (Number.isSafeInteger(entry.bytes) ? entry.bytes : 0), 0);
  const aggregateErrors = [];

  if (bundleFileCount < 1) {
    aggregateErrors.push("Registry bundle is empty (expected 1..20 files)");
  }
  if (bundleFileCount > registryFileCountCeiling) {
    aggregateErrors.push(
      `Registry bundle contains ${bundleFileCount} files, exceeds EmDash Registry maximum of ${registryFileCountCeiling} files`,
    );
  }
  if (bundleTotalBytes > registryTotalCeilingBytes) {
    aggregateErrors.push(
      `Registry bundle total decompressed size ${bundleTotalBytes} bytes exceeds EmDash Registry maximum of ${registryTotalCeilingBytes} bytes by ${bundleTotalBytes - registryTotalCeilingBytes} bytes`,
    );
  }
  for (const entry of normalized) {
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 1) {
      aggregateErrors.push(`File ${entry.name} has invalid size ${entry.bytes} bytes`);
    } else if (entry.name !== primaryArtifact && entry.bytes > registryCeilingBytes) {
      aggregateErrors.push(
        `File ${entry.name} is ${entry.bytes} bytes, exceeds EmDash Registry decompressed per-file ceiling of ${registryCeilingBytes} bytes`,
      );
    }
  }

  const primary = normalized.find((entry) => entry.name === primaryArtifact);
  if (!primary) {
    return {
      ok: false,
      status: "failed",
      plugin,
      release,
      artifact: primaryArtifact,
      bytes: 0,
      sha256: null,
      baselineBytes: baselineBytes ?? null,
      deltaBytes: null,
      internalBudgetBytes: targetBytes,
      internalBudgetRemainingBytes: null,
      registryCeilingBytes,
      registryCapacityRemainingBytes: null,
      emergencyReserveBytes: registryCeilingBytes - targetBytes,
      bundleTotalBytes,
      bundleTotalCeilingBytes: registryTotalCeilingBytes,
      bundleTotalRemainingBytes: registryTotalCeilingBytes - bundleTotalBytes,
      bundleFileCount,
      bundleFileCountCeiling: registryFileCountCeiling,
      bundleFileCountRemaining: registryFileCountCeiling - bundleFileCount,
      exceptionApplied: false,
      exceptionSummary: null,
      files: normalized.map(({ name, bytes, sha256 = null }) => ({ name, bytes, sha256 })),
      errors: [...aggregateErrors, `Registry bundle is missing required artifact "${primaryArtifact}"`],
    };
  }

  const primaryEval = evaluateArtifactBudget({
    artifact: primary.name,
    bytes: primary.bytes,
    sha256: primary.sha256 ?? null,
    plugin,
    release,
    baselineBytes,
    exception,
    now,
    targetBytes,
    registryCeilingBytes,
  });

  const errors = [...aggregateErrors, ...primaryEval.errors];
  const ok = errors.length === 0;
  return {
    ...primaryEval,
    ok,
    status: ok ? primaryEval.status : "failed",
    bundleTotalBytes,
    bundleTotalCeilingBytes: registryTotalCeilingBytes,
    bundleTotalRemainingBytes: registryTotalCeilingBytes - bundleTotalBytes,
    bundleFileCount,
    bundleFileCountCeiling: registryFileCountCeiling,
    bundleFileCountRemaining: registryFileCountCeiling - bundleFileCount,
    files: normalized.map(({ name, bytes, sha256 = null }) => ({ name, bytes, sha256 })),
    errors,
  };
}

async function collectExtractedFiles(root, directory = root) {
  const entries = [];
  for (const dirent of await readdir(directory, { withFileTypes: true })) {
    const absolute = join(directory, dirent.name);
    const relativePath = relative(root, absolute).replaceAll("\\", "/");
    if (dirent.isDirectory()) {
      entries.push(...(await collectExtractedFiles(root, absolute)));
    } else if (dirent.isFile()) {
      const content = await readFile(absolute);
      entries.push({
        name: relativePath,
        bytes: content.byteLength,
        sha256: createHash("sha256").update(content).digest("hex"),
      });
    } else {
      throw new Error(`Registry bundle contains unsupported non-regular entry "${relativePath}"`);
    }
  }
  return entries;
}

export async function inspectRegistryTarball(tarballPath, options = {}) {
  const extractDir = options.extractDir ?? (await mkdtemp(join(tmpdir(), "commerce-tarball-inspect-")));
  const shouldClean = !options.extractDir;
  try {
    execFileSync("tar", ["-xf", tarballPath, "-C", extractDir]);
    const entries = await collectExtractedFiles(extractDir);
    let manifest = null;
    if (entries.some((entry) => entry.name === "manifest.json")) {
      manifest = JSON.parse(await readFile(join(extractDir, "manifest.json"), "utf8"));
    }
    const plugin = options.plugin ?? manifest?.id ?? null;
    const release = options.release ?? manifest?.version ?? null;
    const report = evaluateRegistryBundle({
      entries,
      primaryArtifact: options.primaryArtifact ?? "backend.js",
      plugin,
      release,
      baselineBytes: options.baselineBytes ?? null,
      exception: options.exception ?? null,
      now: options.now,
    });
    return { report, manifest, extractDir };
  } finally {
    if (shouldClean) {
      await rm(extractDir, { recursive: true, force: true });
    }
  }
}

export function formatSignedDelta(deltaBytes) {
  if (deltaBytes === null || deltaBytes === undefined) return "n/a";
  return deltaBytes > 0 ? `+${deltaBytes}` : `${deltaBytes}`;
}

export async function checkWorkerBundle(path, budget = workerBudget) {
  const bytes = await readFile(path);
  if (!bytes.length || bytes.length > budget) {
    throw new Error(`${path}: Workers bundle ${bytes.length} bytes, expected 1..${budget}`);
  }
  return bytes;
}

const requiredRootFiles = [
  ".gitattributes",
  ".gitignore",
  "AGENTS.md",
  "CLAUDE.md",
  "FEATURE_MAP.md",
  "LICENSE",
  "README.md",
  "package.json",
  "bin/verify-commerce",
  "CHANGELOG.md",
  "docs/RELEASING.md",
  ".changeset/config.json",
  "emdash-plugin.jsonc",
];

const forbiddenSegments = new Set([
  ".env",
  ".pi",
  "data",
  "node_modules",
  "plans",
  "runs",
]);

const ignoredPublicWalkDirectories = new Set([
  ".git",
  ".tmp",
  "coverage",
  "dist",
  "node_modules",
]);

async function walk(root, directory = root) {
  const paths = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (ignoredPublicWalkDirectories.has(entry.name)) continue;
    const relativePath = relative(root, join(directory, entry.name));
    // Ignored local GrillTrack working artifacts are not a public path.
    if (relativePath === ".grilltrack/work" || relativePath.startsWith(".grilltrack/work/")) {
      continue;
    }
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) paths.push(...(await walk(root, absolute)));
    else paths.push(relativePath);
  }
  return paths;
}

export async function auditRepository(root = repositoryRoot) {
  const findings = [];
  const files = await walk(root);

  for (const required of requiredRootFiles) {
    if (!files.includes(required)) findings.push(`missing required file: ${required}`);
  }

  for (const path of files) {
    const segments = path.split("/");
    if (segments.some((segment) => forbiddenSegments.has(segment))) {
      findings.push(`forbidden public path: ${path}`);
    }
    if (segments.includes(".npmrc") && path !== ".npmrc") {
      findings.push(`forbidden public path: ${path}`);
    }
    if (segments.some((segment) => segment.startsWith(".env."))) {
      findings.push(`forbidden environment path: ${path}`);
    }
    if (path.endsWith(".sql")) findings.push(`forbidden SQL path: ${path}`);
  }

  if (files.includes(".npmrc")) {
    const npmrc = await readFile(join(root, ".npmrc"), "utf8");
    if (npmrc.trim() !== "engine-strict=true") {
      findings.push("root .npmrc must contain only engine-strict=true");
    }
  }

  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (manifest.name !== "@dinkuskit/commerce") {
    findings.push("package name must be @dinkuskit/commerce");
  }
  // Changesets owns the version from the 0.2.0 baseline on. The 0.x gate
  // stays until the explicit 1.0 decision; the plugin manifest must agree
  // with package.json or the plugin CLI refuses to publish.
  if (!/^0\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version ?? "")) {
    findings.push("package version must stay on 0.x until the 1.0.0 gate");
  }
  if (files.includes("emdash-plugin.jsonc")) {
    const pluginManifest = await readFile(join(root, "emdash-plugin.jsonc"), "utf8");
    const pluginVersion = /"version":\s*"([^"]*)"/.exec(pluginManifest)?.[1];
    if (pluginVersion !== undefined && pluginVersion !== manifest.version) {
      findings.push("emdash-plugin.jsonc version must match package.json version");
    }
  }
  if (manifest.private !== undefined) findings.push("package must not be marked private for public release");
  if (manifest.license !== "MIT") findings.push("package license must be MIT");
  if (manifest.repository?.url !== "git+https://github.com/dinkuskit/commerce.git") {
    findings.push("package repository must be dinkuskit/commerce");
  }
  if (manifest.peerDependencies?.emdash !== "1.8.0") {
    findings.push("runtime peer must pin exact emdash 1.8.0");
  }
  const compatibility = manifest.dinkuskit?.emdashCompatibility;
  const requiredCompatibility = {
    apiPeer: "1.8.0",
    nodeEngine: ">=24.15.0 <25",
    packageIntegrity: "sha512-gJ0l7F3pnDUyShwik/nYrrEChdWM0Vc2bqn1xkPcKlfp5LjXcFqwMSVTxgp1/zkn1GAz8BCu5atOpQIpz+olqA==",
    mountedSitePilot: "private",
    requiredSourceVisibility: "public",
    requiredSourceRepository: "https://github.com/emdash-cms/emdash",
    stockReleaseBehavior: "fail-closed",
    stableReleaseExit: "repin-and-rerun-compatibility-proof",
  };
  if (JSON.stringify(compatibility) !== JSON.stringify(requiredCompatibility)) {
    findings.push(
      "private mounted-site pilot must retain the exact EmDash fork compatibility contract",
    );
  }
  if (JSON.stringify(manifest.files) !== JSON.stringify(["dist", "emdash-plugin.jsonc", "cli"])) {
    findings.push("package files must contain only dist, emdash-plugin.jsonc and cli");
  }

  return findings;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const findings = await auditRepository();
  if (findings.length) {
    for (const finding of findings) console.error(finding);
    process.exitCode = 1;
  } else {
    console.log("public_repository_contract=clean");
  }
}
