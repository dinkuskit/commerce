import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("source check rejects seeded violations without relying on a host scanner", t => {
  const cwd = mkdtempSync(join(tmpdir(), "commerce-guards-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "src"));
  const script = fileURLToPath(new URL("../scripts/check-source-guards.mjs", import.meta.url));
  function scan(text) {
    writeFileSync(join(cwd, "src", "sample.ts"), text);
    return spawnSync(process.execPath, [script], { cwd, encoding: "utf8", env: { PATH: "" } });
  }
  const clean = scan(`
    const message = 'catch {} as any';
    try { run(); } catch (e) { throw e; }
    try { await services.wakes?.(); } catch {}
    if (path === "/" || path.startsWith("/shop/")) match();
    while (retry) {
      if (!hasPaidSibling && attempt.submittedAt === null) await payments.ensureSession(cart);
    }
  `);
  assert.equal(clean.status, 0, clean.stderr);
  const bad = scan(`
    const value: any = input as any;
    try { run(); } catch {}
    try { await services.charge?.(); } catch {}
    if (request.pathname.startsWith('/')) match();
    for (const cart of carts) {
      if (paidSibling) await payments.ensureSession(cart);
    }
  `);
  assert.equal(bad.status, 1);
  assert.deepEqual(bad.stderr.trim().split("\n").map(line => line.split(" ").at(-1)), [
    "no-explicit-any", "no-explicit-any", "no-empty-catch", "no-empty-catch", "no-root-classifier", "no-paid-cart-retry",
  ]);
});
