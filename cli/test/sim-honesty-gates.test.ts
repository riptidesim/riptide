import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runAssess, type AssessCommandDeps } from "../src/commands/assess.js";
import {
  buildCartographyArtifacts,
  emitCartographyRoot,
  type GuidedSimRunDocument
} from "../src/sim/cartography.js";
import {
  evaluateDeterminism,
  evaluateLifecycle,
  evaluatePersonasActed,
  evaluatePositiveControl,
  evaluateSweepRead
} from "../src/sim/honesty-gates.js";

const SWEEP = { name: "nav_markdown_bps", values: [0, 1000, 3000, 5000], seedsPerValue: 2 };
const CARTO = { class: "lending.v1", riskObjective: "investor dilution" };

const CORE_FLOWS = ["initialize_fund", "deposit", "initiate_withdrawal", "finalize_withdrawal"];

/**
 * A healthy synthetic sweep: control value 0 present and clean, every iteration
 * executes the full lifecycle, no invariant fires.
 */
function healthyDoc(): GuidedSimRunDocument {
  const iterations = [];
  let idx = 0;
  for (const v of SWEEP.values) {
    for (let s = 0; s < SWEEP.seedsPerValue; s += 1) {
      iterations.push({
        iteration: idx,
        seed: idx.toString(16).padStart(64, "0"),
        status: "passed",
        panic: false,
        parameters: { nav_markdown_bps: v },
        metrics: { dilution_loss: 0, bad_debt: 0 },
        tx_outcomes: [
          ...CORE_FLOWS.map((label) => ({ label, ok: true })),
          { label: "invariant:investor_dilution:held", ok: true }
        ]
      });
      idx += 1;
    }
  }
  return { status: "passed", base_seed: "ab".repeat(32), retained_failing_seed: null, iterations };
}

/** Like {@link healthyDoc} but the lifecycle never executed (the `--flows 1` no-op). */
function noOpDoc(): GuidedSimRunDocument {
  const doc = healthyDoc();
  for (const it of doc.iterations) {
    // Only the invariant-check transaction "ran"; no core flow succeeded.
    it.tx_outcomes = [{ label: "invariant:investor_dilution:held", ok: true }];
  }
  return doc;
}

async function assessRoot(root: string): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const deps: AssessCommandDeps = {
    stdoutWrite: (chunk) => {
      stdout += chunk;
    },
    stderrWrite: (chunk) => {
      stderr += chunk;
    },
    color: false
  };
  const code = await runAssess(root, {}, deps);
  return { code, stdout, stderr };
}

// ---------------------------------------------------------------------------
// Unit gate logic
// ---------------------------------------------------------------------------

test("positive-control gate: passes when the declared control is present and clean", () => {
  const r = evaluatePositiveControl(healthyDoc(), { parameter: "nav_markdown_bps", value: 0 });
  assert.equal(r.status, "pass");
});

test("positive-control gate: fails when no control is declared", () => {
  const r = evaluatePositiveControl(healthyDoc(), null);
  assert.equal(r.status, "fail");
  assert.match(r.detail, /no positive control declared/);
});

test("positive-control gate: fails when the control coordinate fired an invariant", () => {
  const doc = healthyDoc();
  doc.iterations[0]!.invariant_fires = ["investor_dilution"];
  const r = evaluatePositiveControl(doc, { parameter: "nav_markdown_bps", value: 0 });
  assert.equal(r.status, "fail");
  assert.match(r.detail, /did not yield the known-correct baseline/);
});

test("lifecycle gate: passes when all declared flows executed", () => {
  const r = evaluateLifecycle(healthyDoc(), { required_flows: CORE_FLOWS });
  assert.equal(r.status, "pass");
});

test("lifecycle gate: flags a no-op as `no-op, not robustness`", () => {
  const r = evaluateLifecycle(noOpDoc(), { required_flows: CORE_FLOWS });
  assert.equal(r.status, "fail");
  assert.match(r.detail, /no-op, not robustness/);
});

test("determinism gate: drift between recorded and on-disk surface hash fails", () => {
  assert.equal(evaluateDeterminism("a".repeat(64), "a".repeat(64)).status, "pass");
  const r = evaluateDeterminism("a".repeat(64), "b".repeat(64));
  assert.equal(r.status, "fail");
  assert.match(r.detail, /determinism drift/);
});

// ---------------------------------------------------------------------------
// Emit-time enforcement at the `assess` boundary (the three negative tests)
// ---------------------------------------------------------------------------

test("assess blocks a guided-sim surface with no positive control", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "honesty-noctrl-"));
  try {
    const artifacts = buildCartographyArtifacts({
      runDoc: healthyDoc(),
      sweep: SWEEP,
      cartography: CARTO,
      positiveControl: null,
      lifecycle: { required_flows: CORE_FLOWS }
    });
    await emitCartographyRoot(artifacts, root);
    const { code, stderr } = await assessRoot(root);
    assert.equal(code, 1, stderr);
    assert.match(stderr, /execution-honesty gates blocked/);
    assert.match(stderr, /positive_control/);
    // The block happens before emit: no assessment is written.
    await assert.rejects(readFile(path.join(root, "assessment.md"), "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("assess blocks a guided-sim surface whose lifecycle never executed (no-op)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "honesty-noop-"));
  try {
    const artifacts = buildCartographyArtifacts({
      runDoc: noOpDoc(),
      sweep: SWEEP,
      cartography: CARTO,
      positiveControl: { parameter: "nav_markdown_bps", value: 0 },
      lifecycle: { required_flows: CORE_FLOWS }
    });
    await emitCartographyRoot(artifacts, root);
    const { code, stderr } = await assessRoot(root);
    assert.equal(code, 1, stderr);
    assert.match(stderr, /lifecycle_executed/);
    assert.match(stderr, /no-op, not robustness/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("assess blocks a guided-sim surface with a determinism drift (tampered risk-surface.json)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "honesty-drift-"));
  try {
    const artifacts = buildCartographyArtifacts({
      runDoc: healthyDoc(),
      sweep: SWEEP,
      cartography: CARTO,
      positiveControl: { parameter: "nav_markdown_bps", value: 0 },
      lifecycle: { required_flows: CORE_FLOWS }
    });
    await emitCartographyRoot(artifacts, root);
    // Simulate a non-deterministic re-run: the surface on disk stays internally
    // valid (its self-digest verifies), but it no longer matches the
    // determinism fingerprint the producer recorded at surface time. The
    // determinism gate must catch that drift.
    const summaryPath = path.join(root, "campaign-summary.json");
    const summary = JSON.parse(await readFile(summaryPath, "utf8")) as {
      execution_honesty: { surface_sha256: string };
    };
    summary.execution_honesty.surface_sha256 = "f".repeat(64);
    await writeFile(summaryPath, JSON.stringify(summary, null, 2), "utf8");
    const { code, stderr } = await assessRoot(root);
    assert.equal(code, 1, stderr);
    assert.match(stderr, /determinism drift/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("assess emits when all execution-honesty gates pass, and surfaces gate status", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "honesty-pass-"));
  try {
    const artifacts = buildCartographyArtifacts({
      runDoc: healthyDoc(),
      sweep: SWEEP,
      cartography: CARTO,
      positiveControl: { parameter: "nav_markdown_bps", value: 0 },
      lifecycle: { required_flows: CORE_FLOWS }
    });
    await emitCartographyRoot(artifacts, root);
    const { code, stdout, stderr } = await assessRoot(root);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /Execution honesty/);
    const markdown = await readFile(path.join(root, "assessment.md"), "utf8");
    assert.match(markdown, /## Execution Honesty/);
    assert.match(markdown, /positive_control/);
    const json = JSON.parse(await readFile(path.join(root, "assessment.json"), "utf8")) as {
      execution_honesty?: { status?: string };
    };
    assert.equal(json.execution_honesty?.status, "pass");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("assess blocks when existing assessment artifacts drift from freshly rendered bytes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "honesty-assess-drift-"));
  try {
    const artifacts = buildCartographyArtifacts({
      runDoc: healthyDoc(),
      sweep: SWEEP,
      cartography: CARTO,
      positiveControl: { parameter: "nav_markdown_bps", value: 0 },
      lifecycle: { required_flows: CORE_FLOWS }
    });
    await emitCartographyRoot(artifacts, root);
    const first = await assessRoot(root);
    assert.equal(first.code, 0, first.stderr);

    await writeFile(path.join(root, "assessment.md"), "tampered\n", "utf8");
    const second = await assessRoot(root);
    assert.equal(second.code, 1, second.stderr);
    assert.match(second.stderr, /assessment\.md drift/);
    assert.match(second.stderr, /determinism/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an Assessment whose personas never acted is emitted, saying the sweep tested only the authored flows", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "honesty-personas-"));
  try {
    const artifacts = buildCartographyArtifacts({
      runDoc: healthyDoc(),
      sweep: SWEEP,
      cartography: CARTO,
      positiveControl: { parameter: "nav_markdown_bps", value: 0 },
      lifecycle: { required_flows: CORE_FLOWS },
      actingPersonas: ["lp", "trader"]
    });
    await emitCartographyRoot(artifacts, root);
    const { code, stdout, stderr } = await assessRoot(root);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /! personas_acted/, "a warning is not shown as a pass");
    const markdown = await readFile(path.join(root, "assessment.md"), "utf8");
    assert.match(markdown, /\| personas_acted \| warn \| the adapter's persona\(s\) `lp`, `trader` never acted: .*tested only the authored flows/);
    const json = JSON.parse(await readFile(path.join(root, "assessment.json"), "utf8")) as {
      execution_honesty?: { status?: string };
    };
    assert.equal(json.execution_honesty?.status, "pass", "a warning does not block");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("personas gate: passes once a flow stepped them, and is absent when no persona can act", () => {
  const stepped = healthyDoc();
  stepped.iterations[3]!.metrics = { ...stepped.iterations[3]!.metrics, persona_steps: 2 };
  assert.equal(evaluatePersonasActed(stepped, ["lp"])?.status, "pass");
  assert.equal(evaluatePersonasActed(healthyDoc(), []), null);
  assert.equal(evaluatePersonasActed(healthyDoc(), null), null);
});

test("personas gate: warns about each actor's trigger key that had no value in any run", () => {
  const doc = healthyDoc();
  const entry = (actor: string, persona: string, key: string, observed: boolean) => ({ actor, persona, key, observed });
  for (const it of doc.iterations) it.metrics = { ...it.metrics, persona_steps: 2 };
  // Ana's vault is seen; Carla, the same persona, never sees hers.
  doc.iterations[0]!.trigger_observations = [entry("ana", "maker", "vault_a", true), entry("carla", "maker", "vault_a", false)];
  // In a later run only Ben steps: Carla's warning stands.
  doc.iterations[1]!.trigger_observations = [entry("ben", "taker", "price", true)];
  const gate = evaluatePersonasActed(doc, ["maker", "taker"]);
  assert.equal(gate?.status, "warn");
  assert.match(gate!.detail, /^trigger observation\(s\) `vault_a` for `carla` \(persona `maker`\) never had a value in any run/);
  assert.match(gate!.detail, /instructions are sent more than one account/);
  assert.doesNotMatch(gate!.detail, /`ana`|`ben`/);

  // Ids with dots stay apart: ("a.b", "c") is not ("a", "b.c").
  doc.iterations[0]!.trigger_observations = [entry("x", "a.b", "c", false), entry("x", "a", "b.c", true)];
  doc.iterations[1]!.trigger_observations = [];
  assert.match(evaluatePersonasActed(doc, ["a"])!.detail, /^trigger observation\(s\) `c` for `x` \(persona `a\.b`\) never/);

  // Seen in any run, the trigger could fire there.
  doc.iterations[1]!.trigger_observations = [entry("x", "a.b", "c", true)];
  assert.equal(evaluatePersonasActed(doc, ["a"])?.status, "pass");
});

test("sweep-read gate: passes when the sim read the swept axis, fails when it never did, says nothing for an older runtime", () => {
  const read = healthyDoc();
  for (const it of read.iterations) it.sweep_axes_read = ["nav_markdown_bps"];
  assert.equal(evaluateSweepRead(read, ["nav_markdown_bps"])?.status, "pass");
  // A parameter a flow records beside the swept axis is never demanded.
  for (const it of read.iterations) it.parameters = { ...it.parameters, recorded_by_a_flow: 1 };
  assert.equal(evaluateSweepRead(read, ["nav_markdown_bps"])?.status, "pass");

  const unread = healthyDoc();
  for (const it of unread.iterations) it.sweep_axes_read = ["nav_markdwn_bps"];
  const gate = evaluateSweepRead(unread, ["nav_markdown_bps"]);
  assert.equal(gate?.status, "fail");
  assert.match(gate!.detail, /^the sweep varies `nav_markdown_bps`, but the sim never read it in any run, so every coordinate ran the same sim/);

  assert.equal(evaluateSweepRead(healthyDoc(), ["nav_markdown_bps"]), null, "a run that recorded no reads cannot be judged");
});

test("sweep-read gate: a recipe value counts only if the same site came out different at different coordinates", () => {
  // Each iteration's coordinate is its own nav_markdown_bps value.
  const recipe = (values: (coordinate: number) => Record<string, number> | undefined, flowRead = false) => {
    const doc = healthyDoc();
    for (const it of doc.iterations) {
      it.sweep_axes_read = flowRead ? ["nav_markdown_bps"] : [];
      const recorded = values(it.parameters!.nav_markdown_bps!);
      if (recorded) it.recipe_sweep_values = { nav_markdown_bps: recorded };
    }
    return evaluateSweepRead(doc, ["nav_markdown_bps"]);
  };
  const coordinates = [...new Set(healthyDoc().iterations.map((it) => it.parameters!.nav_markdown_bps!))];
  assert.ok(coordinates.length >= 2);
  assert.equal(recipe((at) => ({ "fixture a amount": at * 10, "actor ana lamports": 7 }))?.status, "pass", "one site varied");

  const constant = recipe(() => ({ "fixture a amount": 1, "actor ana lamports": 7 }));
  assert.equal(constant?.status, "fail");
  assert.match(constant!.detail, /^the recipe reads `nav_markdown_bps`, but its actor ana lamports came out 7, its fixture a amount came out 1 at every coordinate/);
  assert.match(constant!.detail, /Raise the `scale` in the adapter/);
  assert.match(
    recipe(() => ({ "fixture b_ata[ana] amount": 0, "fixture b_ata[ben] amount": 0 }))!.detail,
    /its fixture b_ata\[ana\] amount, fixture b_ata\[ben\] amount came out 0 at every coordinate/
  );
  assert.equal(recipe(() => ({ "fixture a amount": 1 }), true)?.status, "pass", "a flow that read the axis varies the run itself");

  // Two sites that trade values between coordinates: the value set is the same, yet each site changed.
  const [first] = coordinates;
  assert.equal(
    recipe((at) => (at === first ? { left: 0, right: 1 } : { left: 1, right: 0 }))?.status,
    "pass",
    "a site's change is not hidden by another site"
  );

  // A coordinate whose setup stopped before a site neither proves nor hides variation.
  const early = recipe((at): Record<string, number> => (at === first ? { a: 0 } : { a: 0, b: 1 }));
  assert.equal(early?.status, "fail");
  assert.match(early!.detail, new RegExp(`its b was reached at only ${coordinates.length - 1} of ${coordinates.length} coordinates \\(setup stopped before it at the others\\)`));
  assert.doesNotMatch(early!.detail, /Raise the `scale`/);
});

test("sweep-read gate: on a grid, a site counts for an axis only between cells that differ in that axis alone", () => {
  // x and y each take 0 and 1; one iteration per cell, plus a replicate at (0, 0).
  const grid = (site: (x: number, y: number, replicate: number) => number | undefined, extra?: (x: number) => Record<string, number>) => {
    const base = healthyDoc().iterations[0]!;
    const cells = [[0, 0, 0], [0, 0, 1], [1, 0, 0], [0, 1, 0], [1, 1, 0]] as const;
    const iterations = cells.map(([x, y, replicate], index) => {
      const value = site(x, y, replicate);
      return {
        ...base,
        iteration: index,
        parameters: { x, y, ...(extra?.(x) ?? {}) },
        sweep_axes_read: ["y"],
        recipe_sweep_values: (value === undefined ? {} : { x: { amount: value } }) as Record<string, Record<string, number>>
      };
    });
    return evaluateSweepRead({ ...healthyDoc(), iterations }, ["x", "y"]);
  };
  // The amount follows y, which a flow reads: x changed nothing.
  const follows = grid((_x, y) => y);
  assert.equal(follows?.status, "fail");
  assert.match(follows!.detail, /no recipe value came out different between coordinates that differ only in `x`/);
  assert.equal(grid((x) => x * 10)?.status, "pass", "a value that follows x");
  // Replicates that disagree give the same verdict whichever comes first.
  assert.equal(grid((x, _y, replicate) => (x === 0 && replicate === 1 ? 1 : 0))?.status, grid((x, _y, replicate) => (x === 0 && replicate === 0 ? 1 : 0))?.status);
  // A parameter a flow records beside the axes adds no cell.
  const constant = grid((x, _y, replicate) => (x === 0 && replicate === 1 ? undefined : 5), (x): Record<string, number> => (x === 0 ? { z: 1 } : {}));
  assert.match(constant!.detail, /its amount came out 5 at every coordinate/);
});

test("sweep-read gate: evidence that cannot show what an axis did fails with what is missing", () => {
  const judge = (axes: string[], cells: Array<[Record<string, number>, number | undefined]>) => {
    const base = healthyDoc().iterations[0]!;
    const iterations = cells.map(([parameters, value], index) => ({
      ...base,
      iteration: index,
      parameters,
      sweep_axes_read: axes.filter((axis) => axis !== "x"),
      recipe_sweep_values: (value === undefined ? {} : { x: { amount: value } }) as Record<string, Record<string, number>>
    }));
    return evaluateSweepRead({ ...healthyDoc(), iterations }, axes);
  };
  // Only the diagonal of an x-by-y grid ran: no pair differs in x alone.
  const diagonal = judge(["x", "y"], [[{ x: 0, y: 0 }, 0], [{ x: 1, y: 1 }, 1]]);
  assert.equal(diagonal?.status, "fail");
  assert.match(diagonal!.detail, /no two coordinates that differ only in `x` reached the same recipe value/);
  // Seeds at each coordinate disagree, so nothing follows from the values.
  const seeds = judge(["x"], [[{ x: 0 }, 0], [{ x: 0 }, 1], [{ x: 1 }, 0], [{ x: 1 }, 1]]);
  assert.equal(seeds?.status, "fail");
  assert.match(seeds!.detail, /came out different for seeds at the same coordinate/);
  // An iteration that lacks x is not a coordinate on x.
  assert.equal(judge(["x", "y"], [[{ x: 0, y: 0 }, 0], [{ y: 0 }, 1]])?.status, "fail");
  // A declared axis no iteration recorded is not silently skipped.
  const unrecorded = judge(["x", "y"], [[{ y: 0 }, 0], [{ y: 1 }, 1]]);
  assert.equal(unrecorded?.status, "fail");
  assert.match(unrecorded!.detail, /no iteration recorded a coordinate on it/);
});

test("sweep-read gate: an earlier runtime's list of recipe values is no evidence", () => {
  // At the first coordinate setup stopped before a second constant value: [7], elsewhere [0, 7].
  const doc = healthyDoc();
  const first = doc.iterations[0]!.parameters!.nav_markdown_bps;
  for (const it of doc.iterations) {
    it.sweep_axes_read = [];
    (it as { recipe_sweep_values?: unknown }).recipe_sweep_values = { nav_markdown_bps: it.parameters!.nav_markdown_bps === first ? [7] : [0, 7] };
  }
  assert.equal(evaluateSweepRead(doc, ["nav_markdown_bps"])?.status, "fail");
});

test("sweep-read gate: an axis named like an object property is judged like any other", () => {
  const doc = healthyDoc();
  for (const it of doc.iterations) {
    it.parameters = { constructor: it.parameters!.nav_markdown_bps! };
    it.sweep_axes_read = [];
    it.recipe_sweep_values = {};
  }
  assert.match(evaluateSweepRead(doc, ["constructor"])!.detail, /^the sweep varies `constructor`, but the sim never read it/);
});

test("assess blocks a guided-sim surface whose swept axis the sim never read", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "honesty-unread-"));
  try {
    const doc = healthyDoc();
    for (const it of doc.iterations) it.sweep_axes_read = [];
    const artifacts = buildCartographyArtifacts({
      runDoc: doc,
      sweep: SWEEP,
      cartography: CARTO,
      positiveControl: { parameter: "nav_markdown_bps", value: 0 },
      lifecycle: { required_flows: CORE_FLOWS }
    });
    await emitCartographyRoot(artifacts, root);
    const { code, stderr } = await assessRoot(root);
    assert.equal(code, 1, stderr);
    assert.match(stderr, /sweep_read/);
    assert.match(stderr, /surface is one point repeated/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
