import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runAssess, type AssessCommandDeps } from "../src/commands/assess.js";
import {
  buildCartographyArtifacts,
  emitCartographyRoot,
  formatSweepFlags,
  iterationStatus,
  mapIterationsToRuns,
  readSweepConfig,
  sweepAxes,
  type GuidedSimRunDocument
} from "../src/sim/cartography.js";
import { renderRiskSurfaceNarrative } from "../src/report/surface-narrative.js";
import type { RiskSurfaceDocument } from "../src/campaign/surface.js";

/**
 * A synthetic guided-sim sweep over `rate_shock_bps`: 4 values x 3 seeds, where
 * the solvency invariant fires with rising frequency as the shock climbs, one
 * iteration carries a returned execution error, and bad_debt / liquidations are
 * recorded. Fixed inputs so the surface bytes are pinnable.
 */
function syntheticSweepDoc(): GuidedSimRunDocument {
  const values = [0, 100, 300, 500];
  const seedsPerValue = 3;
  const iterations = [];
  let idx = 0;
  for (const v of values) {
    for (let s = 0; s < seedsPerValue; s += 1) {
      const fires = v >= 300 && s < (v === 500 ? 3 : 1) ? ["solvency"] : [];
      // The single 100-bps replicate s===2 simulates a returned execution error
      // (runner marks it "failed") — it must NOT count as an invariant failure.
      const returnedError = v === 100 && s === 2;
      iterations.push({
        iteration: idx,
        seed: idx.toString(16).padStart(64, "0"),
        status: returnedError ? "failed" : "passed",
        panic: false,
        parameters: { rate_shock_bps: v },
        metrics: { bad_debt: v * 10 + s, liquidations: Math.max(0, Math.floor((v - 200) / 100)) },
        tx_outcomes: [
          { label: "open_swap", ok: true },
          { label: "settle_period", ok: true },
          { label: "liquidate_position", ok: true },
          { label: "invariant:solvency:held", ok: true }
        ],
        ...(fires.length ? { invariant_fires: fires } : {})
      });
      idx += 1;
    }
  }
  return {
    status: "passed",
    base_seed: "52".repeat(32),
    retained_failing_seed: null,
    iterations
  };
}

const SWEEP = { name: "rate_shock_bps", values: [0, 100, 300, 500], seedsPerValue: 3 };
const CARTO = { class: "lending.v1", riskObjective: "solvency" };

test("sim cartography: returned execution errors are `error`, only invariant fires are `fail`", () => {
  assert.equal(
    iterationStatus({ iteration: 0, seed: "x", status: "failed", invariant_fires: [] }),
    "error",
    "a non-panic returned error must not inflate the invariant-failure rate"
  );
  assert.equal(
    iterationStatus({ iteration: 0, seed: "x", status: "panic", panic: true }),
    "error"
  );
  assert.equal(
    iterationStatus({ iteration: 0, seed: "x", status: "passed", invariant_fires: ["solvency"] }),
    "fail",
    "a declared invariant fire is the economic-failure signal"
  );
  assert.equal(iterationStatus({ iteration: 0, seed: "x", status: "passed" }), "pass");
});

test("sim cartography: reads multi-axis sweep manifests for runner forwarding", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "carto-multi-axis-"));
  try {
    const manifestPath = path.join(root, "Riptide.toml");
    await writeFile(
      manifestPath,
      `
[sim.sweep]
seeds_per_value = 2

[[sim.sweep.axes]]
name = "rate_shock_bps"
values = [0, 300]

[[sim.sweep.axes]]
name = "collateral_ratio"
values = [1.2, 1.5, 2.0]
`,
      "utf8"
    );

    const sweep = await readSweepConfig(manifestPath);
    assert.ok(sweep);
    assert.equal(sweep.name, "rate_shock_bps");
    assert.deepEqual(sweepAxes(sweep), [
      { name: "rate_shock_bps", values: [0, 300] },
      { name: "collateral_ratio", values: [1.2, 1.5, 2.0] }
    ]);
    assert.deepEqual(formatSweepFlags(sweep), [
      "rate_shock_bps=0,300",
      "collateral_ratio=1.2,1.5,2"
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sim cartography: only records observations the sweep actually measured", () => {
  const doc = syntheticSweepDoc();
  const { campaignSummary } = buildCartographyArtifacts({
    runDoc: doc,
    sweep: SWEEP,
    cartography: CARTO
  });
  const lending = campaignSummary.lending;
  assert.ok(lending);
  // liquidations and bad_debt are recorded; utilization/tvl/available_liquidity are not.
  assert.deepEqual(lending.observations_used, ["bad_debt", "liquidations"]);
  // total_liquidations is mapped from the recorded metric, not a null placeholder.
  assert.notEqual(lending.total_liquidations.max, null);
  // The cartography producer stamps its provenance on the summary adapter.
  assert.equal(campaignSummary.campaign.adapter, "guided-sim");
});

test("sim cartography: a returned-error iteration is excluded from the failure rate", () => {
  const doc = syntheticSweepDoc();
  const runs = mapIterationsToRuns(doc, "rate_shock_bps");
  const errors = runs.filter((r) => r.status === "error").length;
  const fails = runs.filter((r) => r.status === "fail").length;
  assert.equal(errors, 1, "the single returned-error replicate maps to error");
  // 300-bps: 1 of 3 fires; 500-bps: 3 of 3 fire => 4 invariant failures.
  assert.equal(fails, 4);
});

test("sim cartography: guided-sim root assesses as cartography, discloses provenance, never as a plain campaign", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "carto-prov-"));
  try {
    const artifacts = buildCartographyArtifacts({
      runDoc: syntheticSweepDoc(),
      sweep: SWEEP,
      cartography: CARTO,
      // Declare an honest baseline + lifecycle so the execution-honesty gates
      // pass and the assessment emits (the gates are exercised in their own
      // suite). The synthetic sweep runs rate_shock_bps=0 as the control and
      // executes the three core flows every iteration.
      positiveControl: { parameter: "rate_shock_bps", value: 0 },
      lifecycle: { required_flows: ["open_swap", "settle_period", "liquidate_position"] }
    });
    await emitCartographyRoot(artifacts, root);

    let stdout = "";
    const deps: AssessCommandDeps = {
      stdoutWrite: (chunk) => {
        stdout += chunk;
      },
      stderrWrite: () => {},
      color: false
    };
    const exitCode = await runAssess(root, {}, deps);
    assert.equal(exitCode, 0, stdout);

    const md = await readFile(path.join(root, "assessment.md"), "utf8");
    // Cartography shape (heatmap), not the correctness no-heatmap degradation.
    assert.match(md, /## Risk Surface/);
    assert.doesNotMatch(md, /correctness-dominated assessment, so there is no risk-surface heatmap/);
    // Provenance is disclosed on the first screen and names the true source.
    assert.match(md, /campaign-cartography artifacts via `riptide sim surface`/);
    assert.match(md, /guided-simulation parameter sweep converted into campaign-cartography artifacts/i);
    // Evidence tiers are guided-sim-labelled, never bare campaign tiers.
    assert.match(md, /guided-sim sweep/);
    assert.match(md, /guided-sim adversarial sweep/);
    assert.doesNotMatch(md, /\| focused campaign \|/);
    // The reproduction path is the guided-sim pipeline, not a campaign run.
    assert.match(md, /riptide sim run \(sweep\) -> riptide sim surface -> riptide assess/);
    // Scope names the real exercised flows (from tx labels), excluding the
    // invariant-check transaction, instead of an opaque single dispatch.
    assert.match(md, /guided-sim flow `open_swap`/);
    assert.match(md, /guided-sim flow `liquidate_position`/);
    assert.doesNotMatch(md, /guided-sim flow `invariant:/);

    // The model JSON (hashed facts) carries the guided-sim adapter marker.
    const model = JSON.parse(await readFile(path.join(root, "assessment.json"), "utf8")) as {
      campaign: { adapter: string };
      surface: unknown;
    };
    assert.equal(model.campaign.adapter, "guided-sim");
    assert.notEqual(model.surface, null, "cartography model embeds the risk surface");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sim cartography: risk-surface.json bytes are stable for a fixed sweep (R6.4 determinism pin)", async () => {
  const a = buildCartographyArtifacts({ runDoc: syntheticSweepDoc(), sweep: SWEEP, cartography: CARTO });
  const b = buildCartographyArtifacts({ runDoc: syntheticSweepDoc(), sweep: SWEEP, cartography: CARTO });
  assert.equal(a.riskSurfaceJson, b.riskSurfaceJson, "same sweep input -> byte-identical surface");
  const digest = createHash("sha256").update(a.riskSurfaceJson, "utf8").digest("hex");
  assert.equal(digest, SURFACE_SHA256, "guided-sim cartography surface bytes drifted from the recorded pin");
});

test("sim cartography: a cell is judged on its completed runs, so a cell of errored runs is empty, not safe", () => {
  const doc = syntheticSweepDoc();
  // Every run at 0 bps errors: before, the cell read 3 runs at a 0% failure rate.
  for (const iteration of doc.iterations) {
    if ((iteration.parameters as Record<string, number>).rate_shock_bps === 0) iteration.status = "failed";
  }
  const surface = JSON.parse(buildCartographyArtifacts({ runDoc: doc, sweep: SWEEP, cartography: CARTO }).riskSurfaceJson) as {
    cells: Array<{ coords: Array<{ bin_index: number }>; run_count: number; invariant_failure_rate: number }>;
    warnings: string[];
  };
  const cell = (bin: number) => surface.cells.find((candidate) => candidate.coords[0]!.bin_index === bin)!;
  assert.equal(cell(0).run_count, 0);
  assert.equal(cell(1).run_count, 2, "the 100-bps cell keeps its two completed runs, not the errored third");
  assert.ok(surface.warnings.some((warning) => /4 run\(s\) errored or were skipped and are left off the surface/.test(warning)), surface.warnings.join(" | "));
});

// Recorded gate hash for the synthetic sweep above. Regenerate intentionally if
// the surface schema or this fixture changes.
const SURFACE_SHA256 = "e655d3afea7b67ffae902ac3f95c7925fa8ca674d90c0cd7d19bd0056a31d30b";

/**
 * A synthetic 2-D guided-sim sweep over `rate_shock_bps` x `collateral_ratio`
 * (2 x 3 values, 2 seeds each = 12 iterations). The solvency invariant fires
 * only in the high-shock / low-collateral region, so the surface carries an
 * *interaction* the marginal 1-D slices flatten: failure climbs with the shock
 * but is tempered as the collateral ratio rises. Crucially, EVERY iteration
 * records BOTH axes — the placeability invariant — so the 2x3 grid is fully
 * populated (no run dropped for a missing axis coordinate).
 */
function synthetic2dSweepDoc(): GuidedSimRunDocument {
  const shocks = [0, 300];
  const ratios = [1.2, 1.5, 2.0];
  const seedsPerValue = 2;
  const iterations = [];
  let idx = 0;
  for (const shock of shocks) {
    for (const ratio of ratios) {
      // Fires per (shock, ratio) cell, out of 2 replicates:
      //   shock 0   -> never                 (the safe row)
      //   shock 300 -> 2 at cr<=1.5, 1 at cr 2.0  (the interaction corner)
      const firesInCell = shock === 0 ? 0 : ratio <= 1.5 ? 2 : 1;
      for (let s = 0; s < seedsPerValue; s += 1) {
        const fires = s < firesInCell ? ["solvency"] : [];
        iterations.push({
          iteration: idx,
          seed: idx.toString(16).padStart(64, "0"),
          status: "passed",
          panic: false,
          parameters: { rate_shock_bps: shock, collateral_ratio: ratio },
          metrics: { bad_debt: shock * 10 + (2 - ratio) * 100 + s },
          tx_outcomes: [
            { label: "open_swap", ok: true },
            { label: "liquidate_position", ok: true }
          ],
          ...(fires.length ? { invariant_fires: fires } : {})
        });
        idx += 1;
      }
    }
  }
  return {
    status: "passed",
    base_seed: "5151".repeat(16),
    retained_failing_seed: null,
    iterations
  };
}

// Multi-axis sweep config in the producer's normalized form (the `axes` list is
// what `readSweepConfig` yields for an `[[sim.sweep.axes]]` manifest).
const SWEEP_2D = {
  name: "rate_shock_bps",
  values: [0, 300],
  seedsPerValue: 2,
  axes: [
    { name: "rate_shock_bps", values: [0, 300] },
    { name: "collateral_ratio", values: [1.2, 1.5, 2.0] }
  ]
};

test("sim cartography: a 2-D sweep maps both axes into a full 2-D surface + rows x columns heatmap", () => {
  const artifacts = buildCartographyArtifacts({
    runDoc: synthetic2dSweepDoc(),
    sweep: SWEEP_2D,
    cartography: CARTO
  });
  const surface = JSON.parse(artifacts.riskSurfaceJson) as RiskSurfaceDocument;

  // Both declared axes survive into the surface (each varies over >= 2 bins).
  assert.deepEqual(
    surface.axes.map((a) => a.name).slice().sort(),
    ["collateral_ratio", "rate_shock_bps"]
  );

  // Full 2 x 3 cell grid, every cell populated by its 2 replicates: no run was
  // dropped for a missing axis (R2.2 — `mapIterationsToRuns` carried BOTH axes
  // into `sampledParameters`, so `placeRun` placed all 12 iterations).
  assert.equal(surface.cells.length, 6);
  assert.ok(
    surface.cells.every((c) => c.run_count === 2),
    "every (shock, ratio) cell holds its 2 replicates — no run dropped for a missing axis"
  );

  // Both axes are ranked for sensitivity; the shock dominates (rank 1, -> rows).
  assert.deepEqual(
    surface.sensitivity.ranking.map((r) => r.axis).slice().sort(),
    ["collateral_ratio", "rate_shock_bps"]
  );
  assert.equal(surface.sensitivity.ranking[0]!.axis, "rate_shock_bps");

  // The per-axis marginal summaries carry BOTH axes (R2.3).
  assert.deepEqual(
    Object.keys(artifacts.campaignSummary.parameters).slice().sort(),
    ["collateral_ratio", "rate_shock_bps"]
  );

  // The safe region names bounds on BOTH axes (the safe corner is the shock=0 row).
  assert.notEqual(surface.safe_region.status, "none");
  assert.deepEqual(
    surface.safe_region.bounds.map((b) => b.axis).slice().sort(),
    ["collateral_ratio", "rate_shock_bps"]
  );

  // The heatmap renders as a single 2-D rows x columns grid (rank-1 axis ->
  // rows, rank-2 -> columns), NOT two stacked 1-D gradients.
  const narrative = renderRiskSurfaceNarrative(surface);
  assert.match(
    narrative,
    /Rows: `rate_shock_bps` \(most sensitive, rank 1\)\. Columns: `collateral_ratio` \(rank 2\)\./
  );
  assert.match(narrative, /rate_shock_bps ↓ \\ collateral_ratio →/);
  // The high-shock / low-collateral corner is the worst cell; the safe shock=0
  // row reads 0%. (Both rows present => a real 2-D grid.)
  assert.match(narrative, /\| 0 \| ░ 0\.0% \| ░ 0\.0% \| ░ 0\.0% \|/);
  assert.match(narrative, /\| 300 \| █ 100\.0% \| █ 100\.0% \| ▓ 50\.0% \|/);
});

test("sim cartography: the summary names which invariant broke at which tested value", () => {
  const run = (value: number, seed: string, extra: object = {}) => ({
    iteration: 0,
    seed,
    status: "passed",
    parameters: { rate_shock_bps: value },
    ...extra
  });
  const { campaignSummary } = buildCartographyArtifacts({
    runDoc: {
      status: "passed",
      base_seed: "52".repeat(32),
      retained_failing_seed: null,
      iterations: [
        run(0, "a"),
        run(0, "b", { status: "failed", error: "boom" }),
        run(300, "c", { invariant_fires: ["solvency", "floor"] }),
        run(300, "d", {
          invariant_fires: ["solvency"],
          step_checked_invariants: ["price"],
          invariant_steps: [{ invariant: "price", step: 0, outcome: "unavailable" }]
        })
      ]
    },
    sweep: { name: "rate_shock_bps", values: [300, 0], seedsPerValue: 2 },
    cartography: CARTO
  });
  const none = { broke: 0, seed: null };
  assert.deepEqual(campaignSummary.guided_sim_value_outcomes, {
    schema_version: "value-outcomes.v1",
    axes: ["rate_shock_bps"],
    planned_runs: 4,
    missing_runs: 0,
    invariants: ["floor", "price", "solvency"],
    invariants_complete: false,
    values: [
      {
        coordinate: { rate_shock_bps: 300 },
        runs: 2,
        checked_runs: 2,
        check_error_runs: 0,
        unfinished_runs: 0,
        broken_runs: 2,
        unnamed_break_runs: 0,
        results: [
          { invariant: "floor", broke: 1, held: 1, not_judged: 0, seed: "c" },
          { invariant: "price", ...none, held: 1, not_judged: 1 },
          { invariant: "solvency", broke: 2, held: 0, not_judged: 0, seed: "c" }
        ]
      },
      {
        coordinate: { rate_shock_bps: 0 },
        runs: 2,
        checked_runs: 1,
        check_error_runs: 0,
        unfinished_runs: 1,
        broken_runs: 0,
        unnamed_break_runs: 0,
        results: ["floor", "price", "solvency"].map((invariant) => ({ invariant, ...none, held: 1, not_judged: 1 }))
      }
    ]
  });
});

test("sim cartography: a run its end-of-run check stopped still judged what that check lists as judged", () => {
  const checked = ["floor", "price", "solvency"];
  const recorded = (error: string, extra: object = {}, checkedInvariants: string[] | null = checked) => {
    const { campaignSummary } = buildCartographyArtifacts({
      runDoc: {
        status: "passed",
        base_seed: "52".repeat(32),
        retained_failing_seed: null,
        iterations: [
          { iteration: 0, seed: "a", status: "passed", parameters: { rate_shock_bps: 0 } },
          {
            iteration: 1,
            seed: "b",
            status: "failed",
            error,
            first_failure: { stage: "end" },
            parameters: { rate_shock_bps: 300 },
            invariant_fires: ["solvency"],
            ...extra
          }
        ]
      },
      sweep: { name: "rate_shock_bps", values: [0, 300], seedsPerValue: 1 },
      cartography: CARTO,
      checkedInvariants
    });
    const value = campaignSummary.guided_sim_value_outcomes!.values[1]!;
    return {
      ends: [value.checked_runs, value.check_error_runs, value.unfinished_runs],
      held: value.results.filter((result) => result.held > 0).map((result) => result.invariant),
      open: value.results.filter((result) => result.not_judged > 0).map((result) => result.invariant)
    };
  };
  const violated = "invariant `solvency` violated at tick 0";
  const unread = "invariant `price` could not be judged at tick 0: derived `p` = `a / b` failed; division by zero";
  assert.deepEqual(recorded(violated), { ends: [0, 1, 0], held: ["floor", "price"], open: [] });
  assert.deepEqual(recorded(`${violated}; ${unread}`), { ends: [0, 1, 0], held: ["floor"], open: ["price"] });
  assert.deepEqual(recorded(unread, { invariant_fires: [] }).open, ["price"]);

  // Anything else may have stopped before the others were judged.
  const nothing = { ends: [0, 1, 0], held: [], open: ["floor", "price"] };
  assert.deepEqual(recorded("the vault holds 3, not 5"), nothing);
  assert.deepEqual(recorded(`my check: ${violated}`), nothing);
  assert.deepEqual(recorded("invariant `my_own` violated at tick 0"), nothing);
  assert.deepEqual(recorded(`${violated}; the vault holds 3, not 5`), nothing);
  assert.deepEqual(recorded(violated, { first_failure: { stage: "flow" } }), { ...nothing, ends: [0, 0, 1] });
  assert.deepEqual(recorded(violated, { status: "panic", panic: true }), { ...nothing, ends: [0, 0, 1] });
  assert.deepEqual(recorded(violated, {}, null).held, [], "without the adapter, which others it judges is not known");
});

test("sim cartography: a declared value with no run, and a run with no value, are both counted", () => {
  const { campaignSummary } = buildCartographyArtifacts({
    runDoc: {
      status: "passed",
      base_seed: "52".repeat(32),
      retained_failing_seed: null,
      iterations_requested: 6,
      iterations: [
        { iteration: 0, seed: "a", status: "passed", parameters: { rate_shock_bps: 0 } },
        // It panicked before it read the value it ran at.
        { iteration: 1, seed: "b", status: "panic", panic: true, parameters: {} }
      ]
    },
    sweep: { name: "rate_shock_bps", values: [0, 300], seedsPerValue: 3 },
    cartography: CARTO
  });
  const outcomes = campaignSummary.guided_sim_value_outcomes!;
  assert.equal(outcomes.missing_runs, 5);
  assert.deepEqual(outcomes.values.map(({ coordinate, runs }) => [coordinate.rate_shock_bps, runs]), [[0, 1], [300, 0]]);
});

test("sim cartography: a sweep axis declares who controls it, in both manifest forms", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "carto-control-"));
  try {
    const flat = path.join(root, "flat.toml");
    await writeFile(
      flat,
      '[sim.sweep]\nname = "donation_multiple"\nvalues = [0, 1, 10]\ncontrol = "adversary"\n',
      "utf8"
    );
    assert.deepEqual(sweepAxes((await readSweepConfig(flat))!), [
      { name: "donation_multiple", values: [0, 1, 10], control: "adversary" }
    ]);

    const multi = path.join(root, "multi.toml");
    await writeFile(
      multi,
      [
        "[sim.sweep]",
        "[[sim.sweep.axes]]",
        'name = "donation_multiple"',
        "values = [0, 1]",
        'control = "adversary"',
        "[[sim.sweep.axes]]",
        'name = "fee_bps"',
        "values = [10, 30]",
        'control = "protocol"',
        ""
      ].join("\n"),
      "utf8"
    );
    assert.deepEqual(sweepAxes((await readSweepConfig(multi))!), [
      { name: "donation_multiple", values: [0, 1], control: "adversary" },
      { name: "fee_bps", values: [10, 30], control: "protocol" }
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sim cartography: the surface records a declared axis control, and only when declared", () => {
  const plain = buildCartographyArtifacts({ runDoc: syntheticSweepDoc(), sweep: SWEEP, cartography: CARTO });
  assert.doesNotMatch(plain.riskSurfaceJson, /"control"/);

  const adversarial = buildCartographyArtifacts({
    runDoc: syntheticSweepDoc(),
    sweep: { ...SWEEP, control: "adversary" },
    cartography: CARTO
  });
  const surface = JSON.parse(adversarial.riskSurfaceJson) as RiskSurfaceDocument;
  assert.equal(surface.axes[0]!.control, "adversary");
});

/** A full fee x donation sweep, two seeds per cell (the surface's minimum), failing where `fails` says. */
function feeDonationDoc(fees: number[], donations: number[], fails: (fee: number, donation: number) => boolean): GuidedSimRunDocument {
  return gridDoc({ fee_bps: fees, donation: donations }, (point) => fails(point.fee_bps!, point.donation!));
}

async function assessedMarkdown(doc: GuidedSimRunDocument, sweep: Parameters<typeof buildCartographyArtifacts>[0]["sweep"]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "carto-bounds-"));
  try {
    await emitCartographyRoot(
      buildCartographyArtifacts({
        runDoc: doc,
        sweep,
        cartography: CARTO,
        positiveControl: { parameter: "donation", value: 0 },
        lifecycle: { required_flows: ["deposit"] }
      }),
      root
    );
    assert.equal(await runAssess(root, {}, { stdoutWrite: () => {}, stderrWrite: () => {}, color: false }), 0);
    return await readFile(path.join(root, "assessment.md"), "utf8");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("sim cartography: only protocol-controlled bounds are recommended; market and adversary bounds are conditions", async () => {
  const fees = [1, 5, 9];
  const donations = [0, 10, 100];
  const doc = feeDonationDoc(fees, donations, (fee, donation) => donation === 100 || (fee === 9 && donation === 10));
  const sweepWith = (fee: "protocol" | "market", donation: "adversary" | "market") => ({
    name: "fee_bps",
    values: fees,
    seedsPerValue: 1,
    axes: [
      { name: "fee_bps", values: fees, control: fee },
      { name: "donation", values: donations, control: donation }
    ]
  });

  // Mixed: the fee is recommended, the donation is only the condition it held under.
  const mixed = await assessedMarkdown(doc, sweepWith("protocol", "adversary"));
  assert.match(mixed, /recommended parameter region \(`fee_bps` in \{1, 5\}\) while `donation` in \{0, 10\}/);

  // Market only: nothing is recommended.
  const market = await assessedMarkdown(doc, sweepWith("market", "market"));
  assert.match(market, /region the market did not push into/);
  assert.match(market, /Held only under these market conditions/);
  assert.doesNotMatch(market, /Recommended bounds/);
  assert.doesNotMatch(market, /recommended parameter region/);
});

async function verdictOf(
  doc: GuidedSimRunDocument,
  sweep: Parameters<typeof buildCartographyArtifacts>[0]["sweep"],
  positiveControl = { parameter: "donation", value: 0 }
) {
  const root = await mkdtemp(path.join(os.tmpdir(), "carto-verdict-"));
  try {
    await emitCartographyRoot(
      buildCartographyArtifacts({
        runDoc: doc,
        sweep,
        cartography: CARTO,
        positiveControl,
        lifecycle: { required_flows: ["deposit"] }
      }),
      root
    );
    let output = "";
    const capture = (chunk: string) => {
      output += chunk;
    };
    const exitCode = await runAssess(root, {}, { stdoutWrite: capture, stderrWrite: capture, color: false });
    assert.equal(exitCode, 0, output);
    const model = JSON.parse(await readFile(path.join(root, "assessment.json"), "utf8")) as {
      verdict: { value: string; rationale: string };
    };
    // The recommendation is narrative: rendered into the report, not stored in the model.
    return { ...model.verdict, report: await readFile(path.join(root, "assessment.md"), "utf8") };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Every combination of `axes`, `seeds` runs each, failing where `fails` says and leaving out what `runs` drops. */
function gridDoc(
  axes: Record<string, number[]>,
  fails: (point: Record<string, number>) => boolean,
  runs: (point: Record<string, number>) => number = () => 2
): GuidedSimRunDocument {
  const names = Object.keys(axes);
  let points: Record<string, number>[] = [{}];
  for (const name of names) points = points.flatMap((point) => axes[name]!.map((value) => ({ ...point, [name]: value })));
  const iterations = [];
  let idx = 0;
  for (const point of points) {
    for (let seed = 0; seed < runs(point); seed += 1) {
      iterations.push({
        iteration: idx,
        seed: idx.toString(16).padStart(64, "0"),
        status: "passed",
        panic: false,
        parameters: point,
        metrics: { bad_debt: fails(point) ? 1 : 0 },
        tx_outcomes: [{ label: "deposit", ok: true }],
        ...(fails(point) ? { invariant_fires: ["solvency"] } : {})
      });
      idx += 1;
    }
  }
  return { status: "passed", base_seed: "52".repeat(32), retained_failing_seed: null, iterations };
}

test("sim cartography: needs_fix only when every protocol setting is shown broken and the adversary shown to cause it", async () => {
  const fee = { name: "fee_bps", values: [1, 5], control: "protocol" as const };
  const donation = { name: "donation", values: [0, 10], control: "adversary" as const };
  const sweep = { name: "fee_bps", values: fee.values, seedsPerValue: 2, axes: [fee, donation] };
  const breaksAtFeeOne = (point: Record<string, number>) => point.fee_bps === 1 && point.donation === 10;

  // Every cell ran twice and fee=5 held everywhere: tune, and the advice agrees with the verdict.
  const full = await verdictOf(gridDoc({ fee_bps: fee.values, donation: donation.values }, breaksAtFeeOne), sweep);
  assert.equal(full.value, "needs_campaign_tuning", full.rationale);
  assert.match(full.report, /`fee_bps=5` held at every/);
  assert.doesNotMatch(full.report, /change the program so the invariant holds across the swept region, then rerun/);

  // fee=5 never ran at donation=10: no setting is shown to hold, but none is shown broken either.
  const missing = await verdictOf(
    gridDoc({ fee_bps: fee.values, donation: donation.values }, breaksAtFeeOne, (point) =>
      point.fee_bps === 5 && point.donation === 10 ? 0 : 2
    ),
    sweep
  );
  assert.equal(missing.value, "needs_campaign_tuning", missing.rationale);
  assert.match(missing.rationale, /no protocol setting was shown to hold: `fee_bps=5` ran too few times or left cells empty/);

  // fee=5 ran once per cell where two were declared: too few to recommend it.
  const sparse = await verdictOf(
    gridDoc({ fee_bps: fee.values, donation: donation.values }, breaksAtFeeOne, (point) => (point.fee_bps === 5 ? 1 : 2)),
    sweep
  );
  assert.equal(sparse.value, "needs_campaign_tuning", sparse.rationale);
  assert.match(sparse.rationale, /`fee_bps=5` ran too few times/);

  // A market shock breaks every cell it touches, whatever the donation: not the adversary's doing.
  const shock = { name: "shock", values: [0, 1], control: "market" as const };
  const marketOnly = await verdictOf(
    gridDoc({ fee_bps: fee.values, donation: donation.values, shock: shock.values }, (point) => point.shock === 1),
    { ...sweep, axes: [fee, donation, shock] },
    { parameter: "shock", value: 0 }
  );
  assert.notEqual(marketOnly.value, "needs_fix", marketOnly.rationale);
  assert.doesNotMatch(marketOnly.rationale, /adversary-controlled `donation` reaches/);

  // The adversary breaks both fees, at the calm market only: needs_fix, naming where.
  const shown = await verdictOf(
    gridDoc(
      { fee_bps: fee.values, donation: donation.values, shock: shock.values },
      (point) => point.donation === 10 && point.shock === 0
    ),
    { ...sweep, axes: [fee, donation, shock] },
    { parameter: "shock", value: 1 }
  );
  assert.equal(shown.value, "needs_fix", shown.rationale);
  assert.match(shown.rationale, /`donation` reaches 10 \(at `shock=0`\)/);
});

test("sim cartography: a protocol setting that holds at every adversary value is tuning, not needs_fix", async () => {
  const fees = [1, 5];
  const donations = [100, 10, 0];
  const sweep = {
    name: "fee_bps",
    values: fees,
    seedsPerValue: 2,
    axes: [
      { name: "fee_bps", values: fees, control: "protocol" as const },
      { name: "donation", values: donations, control: "adversary" as const }
    ]
  };

  // Only fee=1 breaks, at donations 100 and 10: fee=5 holds against every donation.
  const tunable = await verdictOf(feeDonationDoc(fees, donations, (fee, donation) => fee === 1 && donation >= 10), sweep);
  assert.equal(tunable.value, "needs_campaign_tuning", tunable.rationale);
  assert.match(tunable.rationale, /protocol setting `fee_bps=5` held at every market and adversary value swept/);
  assert.match(tunable.report, /`fee_bps=5` held at every (market and adversary value swept, so|value the adversary was swept at:) keep the protocol there/);
  assert.doesNotMatch(tunable.report, /not a setting the protocol can hold/);

  // A fee axis that declares no control is still the protocol's to set.
  const undeclared = {
    ...sweep,
    axes: [{ name: "fee_bps", values: fees }, sweep.axes[1]!]
  };
  const tunableUndeclared = await verdictOf(
    feeDonationDoc(fees, donations, (fee, donation) => fee === 1 && donation >= 10),
    undeclared
  );
  assert.equal(tunableUndeclared.value, "needs_campaign_tuning", tunableUndeclared.rationale);

  // Both fees break: no setting holds, and the lowest breaking donation is 10,
  // though the sweep declared 100 first.
  const broken = await verdictOf(feeDonationDoc(fees, donations, (_fee, donation) => donation >= 10), sweep);
  assert.equal(broken.value, "needs_fix", broken.rationale);
  assert.match(broken.rationale, /`donation` reaches 10;/);
});

test("sim cartography: invariant failures along an adversary axis are needs_fix, not tuning", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "carto-needs-fix-"));
  try {
    // Without the returned-error iteration: incomplete evidence is `blocked` first.
    const doc = syntheticSweepDoc();
    doc.iterations = doc.iterations.filter((iteration) => iteration.status === "passed");
    const artifacts = buildCartographyArtifacts({
      runDoc: doc,
      sweep: { ...SWEEP, control: "adversary" },
      cartography: CARTO,
      positiveControl: { parameter: "rate_shock_bps", value: 0 },
      lifecycle: { required_flows: ["open_swap", "settle_period", "liquidate_position"] }
    });
    await emitCartographyRoot(artifacts, root);
    let stdout = "";
    const exitCode = await runAssess(root, {}, {
      stdoutWrite: (chunk) => {
        stdout += chunk;
      },
      stderrWrite: () => {},
      color: false
    });
    assert.equal(exitCode, 0, stdout);
    const model = JSON.parse(await readFile(path.join(root, "assessment.json"), "utf8")) as {
      verdict: { value: string; rationale: string };
    };
    assert.equal(model.verdict.value, "needs_fix");
    assert.match(model.verdict.rationale, /`rate_shock_bps` reaches 300/);
    assert.match(model.verdict.rationale, /no protocol setting/);
    const md = await readFile(path.join(root, "assessment.md"), "utf8");
    assert.doesNotMatch(md, /tune parameters into it/);
    assert.doesNotMatch(md, /Recommended bounds/);
    assert.match(md, /Held only here on adversary-controlled axes/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * The synthetic sweep with `solvency` checked after every flow step: the
 * 300-bps runs that fire break right after a service in step 2 and recover at step 4; the 500-bps
 * runs break at step 1 and stay broken; one 0-bps run never has the account it
 * reads; the rest hold throughout.
 */
function stepCheckedDoc(): GuidedSimRunDocument {
  const doc = syntheticSweepDoc();
  for (const iteration of doc.iterations) {
    const bps = (iteration.parameters as Record<string, number>).rate_shock_bps;
    const fired = (iteration.invariant_fires ?? []).length > 0;
    iteration.step_checked_invariants = ["solvency"];
    if (fired && bps === 300) {
      iteration.invariant_steps = [
        { invariant: "solvency", step: 2, outcome: "breached", service: "OracleService" },
        { invariant: "solvency", step: 4, outcome: "held" }
      ];
    } else if (fired) {
      iteration.invariant_steps = [{ invariant: "solvency", step: 1, outcome: "breached" }];
    } else if (bps === 0 && iteration.iteration === 0) {
      iteration.invariant_steps = [{ invariant: "solvency", step: 0, outcome: "unavailable" }];
    }
  }
  return doc;
}

test("sim cartography: the summary says, per step-checked invariant, where it first broke and whether it recovered", () => {
  const { campaignSummary } = buildCartographyArtifacts({ runDoc: stepCheckedDoc(), sweep: SWEEP, cartography: CARTO });
  // 12 runs, one errored (100 bps, seed 2) and left out: 11 checked.
  assert.deepEqual(campaignSummary.guided_sim_step_checks, [
    {
      invariant: "solvency",
      runs: 11,
      breached_runs: 4,
      first_breach_step: { min: 1, median: 1, max: 2 },
      first_breach_after_service: { OracleService: 1 },
      recovered_runs: 1,
      unjudged_runs: 1
    }
  ]);
  // A sweep with no step checks carries no such field.
  const plain = buildCartographyArtifacts({ runDoc: syntheticSweepDoc(), sweep: SWEEP, cartography: CARTO });
  assert.equal(plain.campaignSummary.guided_sim_step_checks, undefined);
});

test("sim cartography: the Assessment shows what the checks after every flow step found", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "carto-steps-"));
  let markdown: string;
  try {
    await emitCartographyRoot(
      buildCartographyArtifacts({
        runDoc: stepCheckedDoc(),
        sweep: SWEEP,
        cartography: CARTO,
        positiveControl: { parameter: "rate_shock_bps", value: 0 },
        lifecycle: { required_flows: ["open_swap", "settle_period", "liquidate_position"] }
      }),
      root
    );
    let stdout = "";
    const exitCode = await runAssess(root, {}, { stdoutWrite: (chunk) => (stdout += chunk), stderrWrite: () => {}, color: false });
    assert.equal(exitCode, 0, stdout);
    markdown = await readFile(path.join(root, "assessment.md"), "utf8");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  assert.match(markdown, /Invariants checked after every flow step as well as at the end\./);
  assert.match(markdown, /\| `solvency` \| 11 \| 4 \| 1–2 \(median 1\) \| 1 \| 1 \|/);
  assert.match(
    markdown,
    /`solvency` first broke right after a service rather than a flow in 1 of its 4 breaking run\(s\): `OracleService` \(1\)\./
  );
});

test("sim cartography: an every_step invariant never judged at any step blocks the Assessment", async () => {
  const doc = stepCheckedDoc();
  // Its account never exists between flows: unavailable at step 0, every run.
  for (const iteration of doc.iterations) {
    iteration.invariant_steps = [{ invariant: "solvency", step: 0, outcome: "unavailable" }];
  }
  const artifacts = buildCartographyArtifacts({
    runDoc: doc,
    sweep: SWEEP,
    cartography: CARTO,
    positiveControl: { parameter: "rate_shock_bps", value: 0 },
    lifecycle: { required_flows: ["open_swap", "settle_period", "liquidate_position"] }
  });
  const gate = artifacts.campaignSummary.execution_honesty!.gates.find((entry) => entry.id === "step_checks_judged");
  assert.equal(gate?.status, "fail");
  assert.match(gate!.detail, /`solvency` is checked after every flow step but could not be judged at any step of any run/);

  const root = await mkdtemp(path.join(os.tmpdir(), "carto-step-gate-"));
  try {
    await emitCartographyRoot(artifacts, root);
    let stdout = "";
    const exitCode = await runAssess(root, { json: true }, { stdoutWrite: (chunk) => (stdout += chunk), stderrWrite: () => {}, color: false });
    assert.notEqual(exitCode, 0);
    const envelope = JSON.parse(stdout) as { error?: { code: string; message: string } };
    assert.equal(envelope.error?.code, "assess_honesty_gates_blocked");
    assert.match(envelope.error!.message, /step_checks_judged/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // Judged in some run: the gate passes. No step checks: no such gate at all.
  const judged = buildCartographyArtifacts({ runDoc: stepCheckedDoc(), sweep: SWEEP, cartography: CARTO });
  assert.equal(judged.campaignSummary.execution_honesty!.gates.find((entry) => entry.id === "step_checks_judged")?.status, "pass");
  const plain = buildCartographyArtifacts({ runDoc: syntheticSweepDoc(), sweep: SWEEP, cartography: CARTO });
  assert.equal(plain.campaignSummary.execution_honesty!.gates.some((entry) => entry.id === "step_checks_judged"), false);
});

test("sim cartography: a run that broke an invariant and then errored is a failure whose metrics are left out", async () => {
  const doc = syntheticSweepDoc();
  // The first 500-bps run broke solvency, then the program refused a later flow.
  const stopped = doc.iterations.find((iteration) => iteration.parameters?.rate_shock_bps === 500)!;
  stopped.status = "failed";
  stopped.error = "flow liquidate_position failed: custom program error: 0x1771\nlogs follow";
  stopped.metrics = { bad_debt: 999_999, liquidations: 99 };
  const artifacts = buildCartographyArtifacts({
    runDoc: doc,
    sweep: SWEEP,
    cartography: CARTO,
    positiveControl: { parameter: "rate_shock_bps", value: 0 },
    lifecycle: { required_flows: ["open_swap", "settle_period", "liquidate_position"] }
  });
  const summary = artifacts.campaignSummary;
  assert.deepEqual(summary.guided_sim_stopped_after_breach, [
    {
      iteration: stopped.iteration,
      parameters: { rate_shock_bps: 500 },
      invariants: ["solvency"],
      error: "flow liquidate_position failed: custom program error: 0x1771"
    }
  ]);
  // Its partial metrics, and those of the run that errored outright, are in no figure.
  assert.equal(summary.lending!.total_bad_debt.max, 5002);
  assert.equal(summary.lending!.total_liquidations.max, 3);
  assert.equal(summary.lending!.completed_runs_with_metrics, 10);
  const surface = JSON.parse(artifacts.riskSurfaceJson) as {
    warnings: string[];
    cells: Array<{
      coords: Array<{ bin_index: number }>;
      run_count: number;
      invariant_failure_rate: number;
      metrics: Record<string, { count: number }>;
    }>;
  };
  // 500 bps is the fourth bin.
  const cell = surface.cells.find((entry) => entry.coords[0]!.bin_index === 3)!;
  assert.equal(cell.run_count, 3);
  assert.equal(cell.invariant_failure_rate, 1);
  assert.equal(cell.metrics.bad_debt!.count, 2);
  assert.ok(surface.warnings.some((warning) => /1 run\(s\) broke an invariant and then stopped with an error/.test(warning)));

  const root = await mkdtemp(path.join(os.tmpdir(), "carto-stopped-"));
  try {
    await emitCartographyRoot(artifacts, root);
    let stdout = "";
    const exitCode = await runAssess(root, {}, { stdoutWrite: (chunk) => (stdout += chunk), stderrWrite: () => {}, color: false });
    assert.equal(exitCode, 0, stdout);
    const markdown = await readFile(path.join(root, "assessment.md"), "utf8");
    assert.match(markdown, /1 run\(s\) broke an invariant and then stopped with an error\. They count as failures/);
    assert.match(markdown, /- Run 9 at `rate_shock_bps` = 500: broke `solvency`, then stopped: flow liquidate_position failed: custom program error: 0x1771\n/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sim cartography: skipped actions say who skipped them, which account was gone and what it was needed for", async () => {
  const doc = syntheticSweepDoc();
  for (const iteration of doc.iterations.slice(0, 2)) {
    iteration.skipped = { take_offer: 3 };
    iteration.skip_reasons = [
      { instruction: "take_offer", persona: "taker", missing: "offer", needed_for: "maker", count: 2 },
      { instruction: "take_offer", persona: "whale", missing: "offer", needed_for: "maker", count: 1 },
      { instruction: "take_offer", persona: "whale", missing: "offer", needed_for: "offer", unassigned: true, count: 1 }
    ];
  }
  const artifacts = buildCartographyArtifacts({
    runDoc: doc,
    sweep: SWEEP,
    cartography: CARTO,
    positiveControl: { parameter: "rate_shock_bps", value: 0 },
    lifecycle: { required_flows: ["open_swap", "settle_period", "liquidate_position"] }
  });
  assert.deepEqual(artifacts.campaignSummary.guided_sim_skips, [
    {
      instruction: "take_offer",
      count: 6,
      reasons: [
        { persona: "taker", missing: "offer", needed_for: "maker", count: 4 },
        { persona: "whale", missing: "offer", needed_for: "maker", count: 2 },
        { persona: "whale", missing: "offer", needed_for: "offer", unassigned: true, count: 2 }
      ]
    }
  ]);
  const root = await mkdtemp(path.join(os.tmpdir(), "carto-skips-"));
  try {
    await emitCartographyRoot(artifacts, root);
    let stdout = "";
    const exitCode = await runAssess(root, {}, { stdoutWrite: (chunk) => (stdout += chunk), stderrWrite: () => {}, color: false });
    assert.equal(exitCode, 0, stdout);
    const markdown = await readFile(path.join(root, "assessment.md"), "utf8");
    assert.match(
      markdown,
      /\| `take_offer` \| 6 \| `offer` gone, needed for `maker` \(`taker`, 4\); `offer` gone, needed for `maker` \(`whale`, 2\); `offer` never given to the actor: no export or binding \(`whale`, 2\) \| 0 \| — \|/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
