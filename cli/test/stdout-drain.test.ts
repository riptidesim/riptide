// An agent pipes `--json` output into a parser that may read slower than the
// Engine writes. Every byte of the envelope must arrive before the process
// exits, however large it is.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const CLI = path.resolve(process.cwd(), "dist/src/index.js");

/** Runs the CLI with stdout on a pipe nobody reads for the first 300 ms. */
function runWithSlowReader(args: string[], cwd: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    child.stdout.pause();
    setTimeout(() => child.stdout.resume(), 300);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") }));
  });
}

test("a large --json envelope reaches a slow pipe whole", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "riptide-stdout-drain-"));
  const iterations = Array.from({ length: 3000 }, (_, index) => ({
    iteration: index,
    seed: index.toString(16).padStart(64, "0"),
    status: "passed",
    panic: false,
    parameters: {},
    metrics: { balance: index },
    tx_outcomes: [{ label: "deposit", ok: true }]
  }));
  await writeFile(
    path.join(cwd, "guided-sim-run.json"),
    JSON.stringify({
      schema_version: 1,
      status: "passed",
      iterations_requested: iterations.length,
      flows_per_iteration: 1,
      base_seed: "52".repeat(32),
      retained_failing_seed: null,
      iterations
    }),
    "utf8"
  );

  const { code, stdout } = await runWithSlowReader(["review", ".", "--json"], cwd);

  assert.ok(stdout.length > 256 * 1024, `expected a large envelope, got ${stdout.length} bytes`);
  const envelope = JSON.parse(stdout) as { ok: boolean };
  assert.equal(envelope.ok, true);
  assert.equal(code, 0);
});
