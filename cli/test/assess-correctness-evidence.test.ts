import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ingestAssessmentWorkspace } from "../src/assess/model.js";

function runDoc(txOutcomes: object[], skipped?: Record<string, number>): object {
  return {
    schema_version: 1,
    status: "passed",
    iterations_requested: 1,
    flows_per_iteration: 2,
    base_seed: "1337",
    retained_failing_seed: null,
    totals: {
      iterations: 1,
      flows: 2,
      tx_success: 1,
      expected_errors: 0,
      unexpected_errors: 0,
      compute_units: 0,
      service_ticks: 0,
      errors: 0,
      panics: 0
    },
    iterations: [
      {
        iteration: 0,
        seed: "00",
        status: "passed",
        error: null,
        panic: false,
        tx_outcomes: txOutcomes,
        ...(skipped ? { skipped } : {})
      }
    ]
  };
}

async function scopeOf(doc: object) {
  const root = await mkdtemp(path.join(os.tmpdir(), "assess-correctness-evidence-"));
  try {
    await mkdir(path.join(root, "sim", "artifacts", "main"), { recursive: true });
    await writeFile(path.join(root, "sim", "artifacts", "main", "guided-sim-run.json"), JSON.stringify(doc));
    return (await ingestAssessmentWorkspace({ campaignRoot: root })).scope;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a single-run Assessment carries the run's transaction evidence, as a sweep's does", async () => {
  const scope = await scopeOf(
    runDoc(
      [
        { label: "deposit", ok: true, instructions: ["deposit"], actor: "alice" },
        { label: "withdraw", ok: false, instructions: ["withdraw"], actor: "bob", error_name: "InsufficientFunds" }
      ],
      { liquidate: 3 }
    )
  );
  assert.deepEqual(scope.instructions_exercised, ["deposit"]);
  assert.deepEqual(scope.actors_exercised, ["alice"]);
  assert.deepEqual(scope.skips, [{ instruction: "liquidate", count: 3 }]);
  assert.equal(scope.refusals?.[0]?.instruction, "withdraw");
  assert.equal(scope.refusals?.[0]?.error, "InsufficientFunds");
});

test("a single-run Assessment from a run that named nothing leaves the evidence unchecked", async () => {
  const scope = await scopeOf(runDoc([{ label: "deposit", ok: true }]));
  assert.equal(scope.instructions_exercised, undefined);
  assert.equal(scope.actors_exercised, undefined);
  assert.equal(scope.skips, undefined);
});

test("a run that sweeps nothing is one run even when a flow recorded a parameter", async () => {
  const recorded = runDoc([{ label: "deposit", ok: true }]) as { iterations: Array<Record<string, unknown>>; sweep_axes?: string[] };
  recorded.iterations[0]!.parameters = { fee: 3 };
  recorded.sweep_axes = [];
  assert.ok(await scopeOf(recorded), "assessed as a run, not refused as a sweep");

  // The same document from a sweep is refused: a sweep is read from its surface.
  recorded.sweep_axes = ["fee"];
  await assert.rejects(scopeOf(recorded), /assessed from its surface, not as one run/);
});
