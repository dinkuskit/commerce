import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { auditRepository, checkWorkerBundle, releaseBudget, repositoryRoot, workerBudget } from "../scripts/repo-contract.mjs";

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

test("the release gate fails backend.js one byte over 120 KiB, 8 KiB under the Registry's own limit", async t => {
  assert.deepEqual([releaseBudget, workerBudget - releaseBudget], [122_880, 8192]);
  const root = await mkdtemp(join(tmpdir(), "commerce-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "backend.js");
  await writeFile(path, Buffer.alloc(releaseBudget));
  assert.equal((await checkWorkerBundle(path, releaseBudget)).length, 122_880);
  await writeFile(path, Buffer.alloc(releaseBudget + 1));
  await assert.rejects(checkWorkerBundle(path, releaseBudget), /bundle 122881 bytes, expected 1..122880/);
  // The build's own check holds the released file to it.
  assert.match(await readFile(join(repositoryRoot, "scripts/check-registry-bundle.mjs"), "utf8"), /checkWorkerBundle\(resolve\(extracted, 'backend\.js'\), releaseBudget\)/);
});

const requiredPublicFiles = [
  ".gitattributes",
  ".npmrc",
  ".gitignore",
  "AGENTS.md",
  "CLAUDE.md",
  "CONTRIBUTING.md",
  "FEATURE_MAP.md",
  "LICENSE",
  "README.md",
  "REPO_HYGIENE.md",
  "SECURITY.md",
  "VISION.md",
  "bin/verify-commerce",
  "CHANGELOG.md",
  "RELEASING.md",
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
    emdash: "1.7.1",
  },
  dinkuskit: {
    emdashCompatibility: {
      apiPeer: "1.7.1",
      nodeEngine: ">=24.15.0 <25",
      packageIntegrity: "sha512-mZsJTsXtInYTr6o/7RZ9J+DrHbQKzc3ukHoSxREYBqQzzItF9eUfOLkjwhRzRkBBq0fZmbI0RhTSvHtVFA6jsQ==",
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
