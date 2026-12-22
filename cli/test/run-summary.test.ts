// The lines a person reads at the end of `riptide sim run`.
import test from "node:test";
import assert from "node:assert/strict";

import { renderRunSummary } from "../src/sim/run-summary.js";

test("a passing run names what was sent, refused and skipped", () => {
  const lines = renderRunSummary({
    flows_per_iteration: 8,
    iterations: [
      {
        iteration: 0,
        status: "passed",
        tx_outcomes: [
          { label: "genesis offer[ana]", ok: true },
          { label: "take_offer", ok: true },
          { label: "refund_offer", ok: false, error_name: "ConstraintHasOne" }
        ],
        skip_reasons: [{ instruction: "take_offer", missing: "offer", needed_for: "maker", count: 4 }]
      },
      {
        iteration: 1,
        status: "passed",
        tx_outcomes: [{ label: "take_offer", ok: true }],
        skip_reasons: [
          { instruction: "take_offer", missing: "offer", needed_for: "maker", count: 2 },
          { instruction: "refund_offer", missing: "offer", needed_for: "offer", unassigned: true, count: 1 }
        ]
      }
    ]
  });
  assert.deepEqual(lines, [
    "2 iterations × 8 flows: 2 passed",
    "sent: setup 1 ok · refund_offer 0 ok, refused 1 ConstraintHasOne · take_offer 2 ok",
    "skipped: refund_offer 1 (`offer` never given to the actor) · take_offer 6 (`offer` gone)"
  ]);
});

test("a failed run leads with its first failure, and a run that sent nothing says so", () => {
  const lines = renderRunSummary({
    flows_per_iteration: 4,
    iterations: [
      {
        iteration: 0,
        seed: "52ab",
        status: "failed",
        first_failure: { stage: "invariant", failure_message: "vault_empty broke after step 3" },
        tx_outcomes: []
      },
      { iteration: 1, status: "passed", error: "init panicked", tx_outcomes: [] }
    ]
  });
  assert.deepEqual(lines, [
    "2 iterations × 4 flows: 1 failed, 1 errored",
    "first failure: iteration 0 (seed 52ab), invariant: vault_empty broke after step 3",
    "sent: nothing — no flow sent a transaction"
  ]);
});

test("an iteration an invariant stopped is counted as a breach, not as an errored sim", () => {
  const lines = renderRunSummary({
    flows_per_iteration: 2,
    iterations: [
      { iteration: 0, status: "failed", error: "invariant `solvent` violated at tick 0", invariant_fires: ["solvent"], tx_outcomes: [] },
      { iteration: 1, status: "passed", error: "init panicked", tx_outcomes: [] }
    ]
  });
  assert.equal(lines[0], "2 iterations × 2 flows: 1 breached an invariant, 1 errored");
});

test("a refusal the IDL names no error for shows the program's code", () => {
  const lines = renderRunSummary({
    flows_per_iteration: 1,
    iterations: [
      { iteration: 0, status: "passed", tx_outcomes: [{ label: "deposit", ok: false, error: "InstructionError(0, Custom(4))" }] },
      { iteration: 1, status: "passed", tx_outcomes: [{ label: "deposit", ok: false, error: "InstructionError(0, Custom(4))" }] }
    ]
  });
  assert.deepEqual(lines, [
    "2 iterations × 1 flows: 2 passed",
    "sent: deposit 0 ok, refused 2 Custom(4)",
    "  (list the program's errors under `errors` in its IDL to name the codes)"
  ]);
});
