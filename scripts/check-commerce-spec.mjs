import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const moduleName = "DinkusCommerceInvariants";
const broken = "DinkusCommerceBrokenRetry";
const jar = process.env.TLA2TOOLS_JAR || [".tmp/tlc/tla2tools.jar", "tla2tools.jar"].find(existsSync);
const command = jar ? "java" : "tlc";
const args = jar ? ["-Xmx256m", "-cp", resolve(jar), "tlc2.TLC"] : [];

// Isolate TLC's state directory and any counterexample traces from the checkout.
const cwd = mkdtempSync(join(tmpdir(), "commerce-tlc-"));
try {
  for (const file of [`${moduleName}.tla`, `${moduleName}.cfg`, `${broken}.cfg`]) {
    copyFileSync(resolve("specs", file), join(cwd, file));
  }
  for (const config of [moduleName, broken]) {
    const result = spawnSync(command, [
      ...args, "-workers", "1", "-seed", "361", "-fp", "0", "-config", `${config}.cfg`, `${moduleName}.tla`,
    ], { cwd, encoding: "utf8", timeout: 20_000 });
    if (result.error?.code === "ENOENT" && !jar && config === moduleName && !process.env.CI) {
      console.warn("TLC SKIPPED: install tlc or set TLA2TOOLS_JAR to run both models (required in CI).");
      break;
    }
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    if (config === broken) {
      if (result.status !== 12 || !output.includes("Invariant PaidCartBlocksRetrySession is violated.")) {
        throw new Error(`Expected a paid retry counterexample (TLC exit 12), got ${result.status}:\n${output}`);
      }
      console.log("TLC negative control: PaidCartBlocksRetrySession violated as expected (exit 12)");
    } else {
      if (result.status !== 0 || !output.includes("Model checking completed. No error has been found.")) {
        throw new Error(`TLC did not complete the valid model (exit ${result.status}):\n${output}`);
      }
      console.log("TLC passed:", output.match(/.*distinct states found.*/)?.[0]);
    }
  }
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
