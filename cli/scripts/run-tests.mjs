import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const testDir = path.resolve("dist", "test");
const testFiles = readdirSync(testDir)
  .filter((name) => name.endsWith(".test.js"))
  .sort()
  .map((name) => path.join(testDir, name));

const filterWords = process.argv.slice(2).filter((word) => word.trim().length > 0);
const args = ["--test"];
if (filterWords.length > 0) {
  args.push("--test-name-pattern", filterWords.map(escapeRegex).join(".*"));
}
args.push(...testFiles);

// Every temporary directory a test makes goes under one folder for this run,
// removed when the run ends: the tests create thousands and remove few, and
// on a machine whose /tmp is memory they would otherwise pile up.
const runTmp = mkdtempSync(path.join(os.tmpdir(), "riptide-test-run-"));
const env = { ...process.env, TMPDIR: runTmp, TMP: runTmp, TEMP: runTmp };
env.RIPTIDE_REGISTRY_HOME ??= mkdtempSync(path.join(runTmp, "riptide-test-registry-"));

let result;
try {
  result = spawnSync(process.execPath, args, { stdio: "inherit", env });
} finally {
  rmSync(runTmp, { recursive: true, force: true });
}
if (result.error) {
  throw result.error;
}
process.exit(result.status ?? 1);

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
