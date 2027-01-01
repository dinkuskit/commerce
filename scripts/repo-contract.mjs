import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { effectiveSelector } from "./beta-release.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const repositoryRoot = join(here, "..");

// EmDash Registry decompressed bundle limits (RFC 0001 / @emdash-cms/plugin-cli).
export const REGISTRY_FILE_CEILING_BYTES = 128 * 1024;
export const REGISTRY_TOTAL_CEILING_BYTES = 256 * 1024;
export const REGISTRY_FILE_COUNT_CEILING = 20;

// Commerce's own internal target for packaged backend.js: 120 KiB, preserving an 8 KiB emergency reserve below EmDash's 128 KiB per-file ceiling.
export const INTERNAL_TARGET_BYTES = 122_880;
export const EMERGENCY_RESERVE_BYTES = REGISTRY_FILE_CEILING_BYTES - INTERNAL_TARGET_BYTES;

// Named, measured first-pilot baseline for Commerce's real packaged backend.js.
// Fixed reference point (distinct from rolling comparisons against current main); explicit overrides take precedence.
export const FIRST_PILOT_BASELINE = Object.freeze({
  name: "commerce-pilot-cb3e632b",
  commit: "cb3e632bd32602487f068bba71c0c2aaf8e88264",
  artifact: "backend.js",
  bytes: 122_879,
});

export const RESERVE_EXCEPTION_ENV = "COMMERCE_RESERVE_EXCEPTION_FILE";
export const BASELINE_BYTES_ENV = "COMMERCE_BUNDLE_BASELINE_BYTES";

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
  baselineName = null,
  baselineCommit = null,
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
    baselineName: hasBaseline ? baselineName : null,
    baselineCommit: hasBaseline ? baselineCommit : null,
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
  baselineName = null,
  baselineCommit = null,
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
      baselineName: baselineBytes !== null && baselineBytes !== undefined ? baselineName : null,
      baselineCommit: baselineBytes !== null && baselineBytes !== undefined ? baselineCommit : null,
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
    baselineName,
    baselineCommit,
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
    exceptionApplied: ok ? primaryEval.exceptionApplied : false,
    exceptionSummary: ok ? primaryEval.exceptionSummary : null,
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

// Sandboxed Registry plugins are Block Kit JSON only. React and Kumo belong to trusted native admin entries.
const FORBIDDEN_PACKAGE = String.raw`(?:react|react-dom|@cloudflare\/kumo)(?:\/[^"'\`]*)?`;
const FORBIDDEN_SPECIFIER = new RegExp(`^${FORBIDDEN_PACKAGE}$`);
const FORBIDDEN_REGISTRY_CODE = [
  // import/export from, side-effect import, import() and require(), minified or not.
  new RegExp(String.raw`(?:\bfrom|\bimport|\brequire)\s*\(?\s*(["'\`])${FORBIDDEN_PACKAGE}\1`, "g"),
  // A copy of React or Kumo inlined into the bundle.
  /(["'`])react\.(?:transitional\.)?element\1/g,
  /__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED|__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE/g,
  /node_modules\/(?:react|react-dom|@cloudflare\/kumo)\//g,
];

/** Returns each React or Kumo reference found in Registry backend code. */
export function findForbiddenRegistryCode(code) {
  return [...new Set(FORBIDDEN_REGISTRY_CODE.flatMap((pattern) => [...code.matchAll(pattern)].map(([match]) => match)))];
}

/** Walks the sandbox entry's local source graph; packages stay external, so each bare import is checked by name. */
export async function findForbiddenSandboxImports(entry, root = process.cwd()) {
  const { build } = await import("esbuild");
  const { metafile } = await build({
    entryPoints: [entry], absWorkingDir: root, bundle: true, write: false, metafile: true,
    packages: "external", format: "esm", platform: "neutral", logLevel: "silent",
  });
  return Object.entries(metafile.inputs).flatMap(([file, { imports }]) => [
    ...(/\.[jt]sx$/.test(file) ? [`${file} is JSX in the sandbox source graph`] : []),
    ...imports.filter(({ path, external }) => external && FORBIDDEN_SPECIFIER.test(path)).map(({ path }) => `${file} imports ${path}`),
  ]);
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
    const manifestPlugin = typeof manifest?.id === "string" && manifest.id.trim() ? manifest.id.trim() : null;
    const manifestRelease = typeof manifest?.version === "string" && manifest.version.trim() ? manifest.version.trim() : null;
    const expectedManifestPlugin = options.manifestPlugin ?? options.plugin ?? null;
    const primaryArtifact = options.primaryArtifact ?? "backend.js";
    const policyErrors = entries.some((entry) => entry.name === primaryArtifact)
      ? findForbiddenRegistryCode(await readFile(join(extractDir, primaryArtifact), "utf8"))
        .map((match) => `Registry ${primaryArtifact} must not contain React or Kumo (Block Kit only): ${match}`)
      : [];
    const identityErrors = [];
    if (expectedManifestPlugin !== null && manifestPlugin !== expectedManifestPlugin) {
      identityErrors.push(
        `Registry bundle manifest.json id "${manifestPlugin ?? ""}" does not match expected plugin "${expectedManifestPlugin}"`,
      );
    }
    if (options.release !== undefined && options.release !== null && manifestRelease !== options.release) {
      identityErrors.push(
        `Registry bundle manifest.json version "${manifestRelease ?? ""}" does not match expected release "${options.release}"`,
      );
    }
    const evaluated = evaluateRegistryBundle({
      entries,
      primaryArtifact,
      plugin: options.plugin ?? manifestPlugin,
      release: manifestRelease,
      baselineBytes: options.baselineBytes ?? null,
      baselineName: options.baselineName ?? null,
      baselineCommit: options.baselineCommit ?? null,
      exception: options.exception ?? null,
      now: options.now,
    });
    const errors = [...identityErrors, ...policyErrors, ...evaluated.errors];
    const ok = errors.length === 0;
    const report = ok
      ? evaluated
      : {
          ...evaluated,
          ok: false,
          status: "failed",
          exceptionApplied: false,
          exceptionSummary: null,
          errors,
        };
    return { report, manifest, extractDir };
  } finally {
    if (shouldClean) {
      await rm(extractDir, { recursive: true, force: true });
    }
  }
}

export function formatSignedDelta(deltaBytes) {
  if (deltaBytes === null || deltaBytes === undefined) return "n/a";
  return deltaBytes >= 0 ? `+${deltaBytes}` : `${deltaBytes}`;
}

export function parseBaselineBytesValue(raw, sourceLabel = "--baseline-bytes") {
  const normalized = typeof raw === "string" ? raw.trim() : "";
  if (!/^\d+$/.test(normalized)) {
    throw new Error(`Invalid ${sourceLabel} value: ${raw}`);
  }
  return Number(normalized);
}

export function resolveBundleBaseline(explicitBytes = null, env = process.env) {
  if (explicitBytes !== null && explicitBytes !== undefined) {
    const bytes = typeof explicitBytes === "number"
      ? explicitBytes
      : parseBaselineBytesValue(String(explicitBytes), "--baseline-bytes");
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new Error(`Invalid --baseline-bytes value: ${explicitBytes}`);
    }
    return { name: "override", commit: null, artifact: FIRST_PILOT_BASELINE.artifact, bytes };
  }
  const envRaw = env?.[BASELINE_BYTES_ENV];
  if (typeof envRaw === "string" && envRaw.trim() !== "") {
    return {
      name: "override",
      commit: null,
      artifact: FIRST_PILOT_BASELINE.artifact,
      bytes: parseBaselineBytesValue(envRaw, BASELINE_BYTES_ENV),
    };
  }
  return FIRST_PILOT_BASELINE;
}

export function resolveReserveExceptionPath(explicitPath = null, env = process.env) {
  if (explicitPath !== null && explicitPath !== undefined) {
    const trimmed = String(explicitPath).trim();
    if (!trimmed) {
      throw new Error("Invalid --exception value: expected a path to a scoped reserve exception JSON file");
    }
    return trimmed;
  }
  const envRaw = env?.[RESERVE_EXCEPTION_ENV];
  if (typeof envRaw === "string" && envRaw.trim() !== "") {
    return envRaw.trim();
  }
  return null;
}

export async function loadReserveExceptionInput({
  exceptionPath = null,
  env = process.env,
  cwd = process.cwd(),
} = {}) {
  const rawPath = resolveReserveExceptionPath(exceptionPath, env);
  if (!rawPath) return { path: null, exception: null };
  const resolvedPath = resolve(cwd, rawPath);
  const rawText = await readFile(resolvedPath, "utf8");
  let exception;
  try {
    exception = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in reserve exception file ${resolvedPath}: ${error.message}`);
  }
  return { path: resolvedPath, exception };
}

export function parseSharedBundleFlags(argv) {
  let baselineBytes = null;
  let exceptionPath = null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--baseline-bytes") {
      const value = argv[++i];
      if (value === undefined) throw new Error("Missing value for --baseline-bytes");
      baselineBytes = parseBaselineBytesValue(value, "--baseline-bytes");
    } else if (arg === "--exception") {
      const value = argv[++i];
      if (value === undefined || !value.trim() || value.startsWith("--")) {
        throw new Error("Missing value for --exception");
      }
      exceptionPath = value;
    } else {
      rest.push(arg);
    }
  }
  return { baselineBytes, exceptionPath, rest };
}

export async function readPackagePluginIdentity(root = process.cwd()) {
  const manifestSource = await readFile(join(root, "emdash-plugin.jsonc"), "utf8");
  const packageSource = await readFile(join(root, "package.json"), "utf8");
  const manifest = JSON.parse(manifestSource);
  const pkg = JSON.parse(packageSource);
  if (typeof manifest?.slug !== "string" || !manifest.slug.trim()) {
    throw new Error("emdash-plugin.jsonc must define a non-empty string slug");
  }
  if (typeof pkg?.version !== "string" || !pkg.version.trim()) {
    throw new Error("package.json must define a non-empty string version");
  }
  if (manifest.version !== undefined && manifest.version !== pkg.version) {
    throw new Error(`emdash-plugin.jsonc version "${manifest.version}" does not match package.json version "${pkg.version}"`);
  }
  const manifestPlugin = manifest.slug.trim();
  const release = pkg.version.trim();
  const selector = effectiveSelector(`${manifestPlugin}@${release}`);
  if (!selector) {
    throw new Error(`Invalid package plugin identity "${manifestPlugin}@${release}"`);
  }
  const plugin = selector.slice(0, selector.lastIndexOf("@"));
  return {
    plugin,
    manifestPlugin,
    release,
    selector,
    manifest,
    pkg,
    manifestSource,
    packageSource,
  };
}

export async function inspectExtractedRegistryArtifact({
  root = process.cwd(),
  workerArtifact = "dist/sandbox/plugin.mjs",
  packagedArtifact = ".tmp/registry-bundle/extracted/backend.js",
  packagedManifestArtifact = ".tmp/registry-bundle/extracted/manifest.json",
  baselineBytes = null,
  exceptionPath = null,
  env = process.env,
} = {}) {
  const identity = await readPackagePluginIdentity(root);
  const workerBuffer = await checkWorkerBundle(resolve(root, workerArtifact), REGISTRY_FILE_CEILING_BYTES);
  const workerSha256 = createHash("sha256").update(workerBuffer).digest("hex");

  let backendBuffer;
  try {
    backendBuffer = await readFile(resolve(root, packagedArtifact));
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error(
        `Packaged backend.js missing at ${packagedArtifact}; run "npm run build:sandbox" first`,
      );
    }
    throw error;
  }

  let packagedManifest;
  try {
    packagedManifest = JSON.parse(await readFile(resolve(root, packagedManifestArtifact), "utf8"));
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw new Error(
        `Packaged manifest.json missing at ${packagedManifestArtifact}; run "npm run build:sandbox" first`,
      );
    }
    throw error;
  }

  const identityErrors = [];
  if (packagedManifest?.id !== identity.manifestPlugin) {
    identityErrors.push(
      `Packaged manifest.json id "${packagedManifest?.id ?? ""}" does not match emdash-plugin.jsonc slug "${identity.manifestPlugin}"`,
    );
  }
  if (packagedManifest?.version !== identity.release) {
    identityErrors.push(
      `Packaged manifest.json version "${packagedManifest?.version ?? ""}" does not match package.json version "${identity.release}"`,
    );
  }

  const baseline = resolveBundleBaseline(baselineBytes, env);
  const loadedException = await loadReserveExceptionInput({ exceptionPath, env, cwd: root });
  const backendSha256 = createHash("sha256").update(backendBuffer).digest("hex");
  const evaluated = evaluateArtifactBudget({
    artifact: "backend.js",
    bytes: backendBuffer.byteLength,
    sha256: backendSha256,
    plugin: identity.plugin,
    release: identity.release,
    baselineBytes: baseline.bytes,
    baselineName: baseline.name,
    baselineCommit: baseline.commit,
    exception: loadedException.exception,
    targetBytes: INTERNAL_TARGET_BYTES,
    registryCeilingBytes: REGISTRY_FILE_CEILING_BYTES,
  });

  const errors = [...identityErrors, ...evaluated.errors];
  const ok = errors.length === 0;
  const evaluation = ok
    ? evaluated
    : {
        ...evaluated,
        ok: false,
        status: "failed",
        exceptionApplied: false,
        exceptionSummary: null,
        errors,
      };

  return {
    workerArtifact,
    workerBytes: workerBuffer.byteLength,
    workerSha256,
    packagedArtifact,
    packagedManifestArtifact,
    packagedManifest,
    identity,
    baseline,
    exceptionPath: loadedException.path,
    evaluation,
  };
}

export function formatRegistryBundleSummary(
  report,
  { prefix, workerArtifact = null, workerBytes = null, storage = null } = {},
) {
  return [
    ...(prefix ? [prefix] : []),
    `status=${report.status}`,
    ...(report.plugin ? [`plugin=${report.plugin}`] : []),
    ...(report.release ? [`release=${report.release}`] : []),
    `artifact=${report.artifact}`,
    ...(workerArtifact ? [`worker_artifact=${workerArtifact}`, `worker_bytes=${workerBytes}`] : []),
    `backend_bytes=${report.bytes}`,
    ...(report.baselineName ? [`baseline_name=${report.baselineName}`] : []),
    `baseline_bytes=${report.baselineBytes ?? "n/a"}`,
    `delta_bytes=${formatSignedDelta(report.deltaBytes)}`,
    `internal_budget_bytes=${report.internalBudgetBytes}`,
    `internal_budget_remaining_bytes=${report.internalBudgetRemainingBytes ?? "n/a"}`,
    `registry_ceiling_bytes=${report.registryCeilingBytes}`,
    `registry_capacity_remaining_bytes=${report.registryCapacityRemainingBytes ?? "n/a"}`,
    `bundle_total_bytes=${report.bundleTotalBytes}`,
    `bundle_total_remaining_bytes=${report.bundleTotalRemainingBytes}`,
    `bundle_file_count=${report.bundleFileCount}`,
    `bundle_file_count_remaining=${report.bundleFileCountRemaining}`,
    `exception_applied=${report.exceptionApplied}`,
    ...(report.sha256 ? [`backend_sha256=${report.sha256}`] : []),
    ...(storage && storage.length ? [`storage=${storage.join(",")}`] : []),
  ].join(" ");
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
