// A sweep's summary must carry its run provenance to be sent.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runAssess } from "../src/commands/assess.js";
import { runSimSurface } from "../src/commands/sim.js";
import { proveRun } from "./proven-run.js";

const quiet = (cwd: string) => ({ cwd, stdoutWrite: () => {}, stderrWrite: () => {} });

/** A clean two-coordinate sweep, run with provenance and surfaced into its run folder. */
async function surfacedSweep(): Promise<{ cwd: string; summary: string }> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "riptide-assess-provenance-"));
  const simDir = path.join(cwd, ".riptide", "sim");
  const runDir = path.join(simDir, "artifacts", "smoke");
  await mkdir(runDir, { recursive: true });
  await writeFile(
    path.join(simDir, "Riptide.toml"),
    [
      "[sim.sweep]",
      'name = "collateral_price_drop_bps"',
      "values = [0, 300]",
      "seeds_per_value = 2",
      "",
      "[sim.cartography]",
      'class = "lending.v1"',
      'risk_objective = "solvency"',
      "",
      "[sim.positive_control]",
      'parameter = "collateral_price_drop_bps"',
      "value = 0",
      "",
      "[sim.lifecycle]",
      'required_flows = ["deposit_collateral", "liquidate"]',
      ""
    ].join("\n")
  );
  const iterations = [0, 0, 300, 300].map((drop, index) => ({
    iteration: index,
    seed: index.toString(16).padStart(64, "0"),
    status: "passed",
    panic: false,
    parameters: { collateral_price_drop_bps: drop },
    metrics: { bad_debt: 0 },
    tx_outcomes: [
      { label: "deposit_collateral", ok: true },
      { label: "liquidate", ok: true }
    ]
  }));
  await writeFile(
    path.join(runDir, "guided-sim-run.json"),
    JSON.stringify({ schema_version: 1, status: "passed", base_seed: "52".repeat(32), retained_failing_seed: null, iterations })
  );
  await proveRun(runDir, simDir);
  assert.equal(await runSimSurface(".riptide/sim/artifacts/smoke", { sim: ".riptide/sim", json: true }, quiet(cwd)), 0);
  return { cwd, summary: path.join(cwd, ".riptide", "campaign-summary.json") };
}

async function verdictOf(cwd: string, verdict?: string): Promise<{ value: string; rationale: string }> {
  let out = "";
  const code = await runAssess(
    ".riptide",
    { json: true, out: ".riptide/assessment", ...(verdict ? { verdict } : {}) },
    { cwd, stdoutWrite: (chunk) => void (out += chunk), stderrWrite: () => {} }
  );
  assert.equal(code, 0, out);
  const model = JSON.parse(await readFile(path.join(cwd, ".riptide", "assessment", "assessment.json"), "utf8"));
  return model.verdict;
}

test("assess sends a clean sweep only while its summary records the run's provenance", async () => {
  const proven = await surfacedSweep();
  assert.equal((await verdictOf(proven.cwd)).value, "ready_to_send");

  // What a summary surfaced from a run without --out, or by an older CLI, looks like.
  for (const declared of [undefined, "ready_to_send"]) {
    const unproven = await surfacedSweep();
    const summary = JSON.parse(await readFile(unproven.summary, "utf8"));
    delete summary.guided_sim_provenance;
    await writeFile(unproven.summary, JSON.stringify(summary, null, 2));
    const verdict = await verdictOf(unproven.cwd, declared);
    assert.equal(verdict.value, "blocked", `declared ${declared}`);
    assert.match(verdict.rationale, /records no run provenance/);
    assert.match(verdict.rationale, /riptide sim run <crate> --out <run> --json/);
  }
});
