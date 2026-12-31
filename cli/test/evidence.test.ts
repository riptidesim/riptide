// From an Assessment's files to its verdict: what Engine 0.13.0 wrote, what
// this Engine writes, and copies of both with something lost, short, changed
// or contradictory. None of those may come out more favourable.

import test from "node:test";
import assert from "node:assert/strict";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { breachTable, compareBreaches, type BreachTable } from "../src/assess/breach-table.js";
import { AssessmentContextSchema, type AssessmentContext } from "../src/assess/context.js";
import { ingestAssessmentWorkspace, type AssessmentModel } from "../src/assess/model.js";
import { generateAssessmentNarrative } from "../src/assess/narrative.js";
import { renderAssessmentHtml } from "../src/assess/render-html.js";
import { renderAssessmentMarkdown } from "../src/assess/render-markdown.js";
import { runDelta } from "../src/commands/delta.js";
import { runValidate } from "../src/commands/validate.js";
import { crateInvariants } from "../src/sim/generated-from.js";
import { writeCorrectnessWorkspace } from "./assess-fixture.js";
import { deliver, drive, rewriteEngineOutput, singleRunModel, workspace, type AssessmentSpec } from "./swept-workspace.js";

const REPO = path.resolve(process.cwd(), "..");
const EXAMPLE = path.join(REPO, "programs/lending_pool/.riptide");
const LTV = "debt_below_max_borrow";
const COLLATERAL = "debt_below_collateral";

interface Assessment {
  model: AssessmentModel;
  context: AssessmentContext;
}

async function read(dir: string): Promise<Assessment> {
  const json = async (file: string) => JSON.parse(await readFile(path.join(dir, file), "utf8"));
  return { model: await json("assessment.json"), context: await json("assessment-context.json") };
}

const table = ({ model, context }: Assessment) => breachTable(model, context);

/** `held`, `broke` or why not, for one invariant at each value. */
function results(assessment: Assessment, invariant: string): string[] {
  const row = table(assessment).rows.find((entry) => entry.invariant === invariant);
  assert.ok(row, `no row for ${invariant}`);
  return row.cells.map((cell) => (cell.state === "not-judged" ? cell.why : cell.state));
}

/** Two Assessments in one Workspace, each changed after the Engine wrote it, then the gate, the page and the comparison. */
async function judged(
  before: AssessmentSpec,
  after: AssessmentSpec,
  edit: { before?: (facts: any) => object; after?: (facts: any) => object } = {}
) {
  const cwd = await workspace();
  const dirs = [await deliver(cwd, "001", before), await deliver(cwd, "002", after)] as const;
  if (edit.before) await rewriteEngineOutput(path.join(cwd, dirs[0]), edit.before);
  if (edit.after) await rewriteEngineOutput(path.join(cwd, dirs[1]), edit.after);
  const compared = await drive(cwd, (io) => runDelta(...dirs, { json: true, failOnAddedBreach: true }, io));
  // The gate would ask a rerun for its Delta, so it reads this one on its own.
  const alone = path.join(await workspace(), "001");
  await cp(path.join(cwd, dirs[1]), alone, { recursive: true });
  const gate = await drive(path.dirname(alone), (io) => runValidate("001", { json: true }, io));
  const current = await read(path.join(cwd, dirs[1]));
  const html = renderAssessmentHtml("", current.model, { context: current.context });
  return {
    exitCode: compared.exitCode,
    compared: compared.stdout,
    summary: JSON.parse(compared.stdout).data.breaches.summary,
    gate: JSON.parse(gate.stdout),
    title: /<h1>(.*?)<\/h1>/.exec(html)![1]!.replaceAll("&#39;", "'"),
    state: /<p class="state \w+">(.*?)<\/p>/.exec(html)![1]!,
    current
  };
}

test("evidence: the Assessment of Engine 0.13.0 reads as it always did: held where nothing broke, open where a break has no name", async () => {
  const old = await read(path.join(REPO, "cli/test/fixtures/assessment-0.13.0"));
  assert.equal(old.model.value_outcomes, undefined);
  const unnamed = "an invariant broke here, and the Engine Output does not say which";
  assert.deepEqual(results(old, LTV), ["held", "held", "broke", unnamed, unnamed, unnamed, unnamed]);
  assert.deepEqual(results(old, "no_bad_debt").slice(0, 3), ["held", "held", unnamed]);
});

test("evidence: the example's Assessment names every invariant at every price", async () => {
  const example = await read(path.join(EXAMPLE, "assessments/001"));
  assert.deepEqual(example.model.value_outcomes!.invariants, [COLLATERAL, LTV, "no_bad_debt"]);
  assert.deepEqual(results(example, LTV), ["held", "held", "broke", "broke", "broke", "broke", "broke"]);
  assert.deepEqual(results(example, "no_bad_debt"), ["held", "held", "held", "held", "held", "broke", "broke"]);
});

test("evidence: the invariants a crate checks come from the adapter it was generated from", async () => {
  const cwd = await workspace();
  await cp(path.join(EXAMPLE, "adapters"), path.join(cwd, ".riptide/adapters"), { recursive: true });
  await cp(path.join(EXAMPLE, "sim/generated-from.json"), path.join(cwd, ".riptide/sim/generated-from.json"));
  await cp(path.join(REPO, "programs/lending_pool/idl"), path.join(cwd, "target/idl"), { recursive: true });
  const crate = path.join(cwd, ".riptide/sim");
  assert.deepEqual((await crateInvariants(crate))?.sort(), [COLLATERAL, LTV, "no_bad_debt"]);
  const adapter = path.join(cwd, ".riptide/adapters/lending-pool.toml");
  await writeFile(adapter, (await readFile(adapter, "utf8")).replace(/reserve\.bad_debt == 0/, "reserve.bad_debt <= 1"));
  assert.equal(await crateInvariants(crate), null, "the adapter is no longer the one the crate came from");
});

test("evidence: an invariant the Assessment calls a Gap is not held, though its Firing Check fired and nothing broke", async () => {
  const gap = await judged({ breaks: { [LTV]: [80] } }, {
    claim: (context) => {
      for (const entry of context.invariants) if (entry.id === LTV) entry.outcome = "gap";
      context.gaps.push({ subject: LTV, reason: "it reads one position", unblock: "a rerun" });
    }
  });
  assert.equal(gap.exitCode, 3);
  assert.equal(gap.summary.fixed, 0);
  assert.equal(gap.title, "1 invariant held at all 3 tested values; 1 more not fully judged");
  assert.deepEqual(results(gap.current, LTV), Array(3).fill("a Gap: it reads one position"));
});

test("evidence: a value with fewer runs than the sweep planned is not held, whichever Engine wrote it", async () => {
  for (const unnamed of [false, true]) {
    const short = await judged({ breaks: { [LTV]: [80] }, short: 1, unnamed }, { short: 1, unnamed });
    assert.equal(short.exitCode, 3);
    assert.equal(short.summary.fixed, 0);
    assert.notEqual(results(short.current, LTV)[2], "held");
    assert.deepEqual(short.gate.data.invariants.not_judged, [COLLATERAL, LTV]);
    assert.equal(short.gate.data.invariants.held, 0);
  }
});

test("evidence: a run whose end-of-run check reports a break still shows the other invariants held", async () => {
  const breaks = { [LTV]: [90, 80] };
  const extra = ["no_bad_debt"];
  const same = await judged({ breaks, extra, endErrors: true }, { breaks, extra, endErrors: true });
  assert.equal(same.exitCode, 0, "an unchanged rerun");
  assert.deepEqual(results(same.current, COLLATERAL), ["held", "held", "held"]);
  assert.deepEqual(results(same.current, LTV), ["held", "broke", "broke"]);
  assert.equal(same.title, "1 invariant broke, first at oracle_price 90");

  const unread = await judged({}, { breaks: { [LTV]: [80] }, endErrors: true, unread: COLLATERAL });
  const open = "could not be judged in 2 of 2 runs";
  assert.deepEqual(results(unread.current, COLLATERAL), ["held", open, open]);
  assert.deepEqual(results(unread.current, LTV), ["held", "held", "broke"]);
});

test("evidence: totals and a surface that show a break no result names are not held, on the page, in the comparison or at the gate", async () => {
  const contradicted = await judged({ breaks: { [LTV]: [80] } }, { breaks: { [LTV]: [80] }, claim: (context) => {
    context.breaches = [];
    for (const entry of context.invariants) entry.outcome = "held";
  } }, {
    after: (facts) => {
      const value = facts.value_outcomes.values[2];
      value.broken_runs = 0;
      for (const result of value.results) Object.assign(result, { broke: 0, held: 2, not_judged: 0, seed: null });
      return facts;
    }
  });
  assert.equal(contradicted.state, "An invariant fired");
  assert.equal(contradicted.exitCode, 3);
  assert.equal(contradicted.summary.fixed, 0);
  assert.equal(contradicted.gate.ok, false);
  assert.match(contradicted.gate.error.message, /reports no Breach, but the run shows an invariant broke at oracle_price 80 in 2 of 2 runs/);
});

test("evidence: a break the totals count is shown and refused by the gate though the sweep's own record cannot be read", async () => {
  const silent: AssessmentSpec = {
    breaks: { [LTV]: [80] },
    claim: (context) => {
      context.breaches = [];
      for (const entry of context.invariants) entry.outcome = "held";
    }
  };
  const damage: Record<string, (facts: any) => void> = {
    "a bin without its label": (facts) => delete facts.surface.axes[0].bins[1].label,
    "a cell without its run count": (facts) => delete facts.surface.cells[0].run_count,
    "a cell on no axis": (facts) => (facts.surface.cells[0].coords = []),
    "a cell without its run count, and a total missing": (facts) => {
      delete facts.surface.cells[0].run_count;
      delete facts.totals.passed_runs;
    }
  };
  for (const [what, edit] of Object.entries(damage)) {
    const { title, state, exitCode, gate, current } = await judged({}, silent, {
      after: (facts) => {
        edit(facts);
        return facts;
      }
    });
    assert.equal(state, "An invariant fired", what);
    assert.match(title, /^An invariant fired in 2 of \d+ runs$/, what);
    assert.equal(exitCode, 3, what);
    assert.equal(gate.ok, false, what);
    assert.match(gate.error.message, /reports no Breach, but the run shows an invariant broke in 2 of \d+ runs/, what);
    const page = renderAssessmentHtml("", current.model);
    assert.match(page, /<h1>An invariant fired in 2 of \d+ runs<\/h1>/, `${what}, before its Assessment Context is written`);
    const markdown = renderAssessmentMarkdown(current.model, generateAssessmentNarrative(current.model));
    assert.match(markdown, /A declared invariant fired in/, what);
    assert.doesNotMatch(markdown, /not judged|No declared invariant fired across/i, what);
  }
});

test("evidence: a sweep that cannot be read says so, on the page and in the comparison, not that nothing is judged yet", async () => {
  const after = (facts: any) => {
    delete facts.surface.axes[0].bins[1].label;
    return facts;
  };
  const { title, state, exitCode, compared, current } = await judged({}, {}, { after });
  assert.equal(state, "Not readable");
  assert.equal(title, "This Assessment's record of the sweep could not be read");
  assert.match(renderAssessmentHtml("", current.model), /<h1>This Assessment&#39;s record of the sweep could not be read<\/h1>/);
  assert.equal(exitCode, 3);
  assert.match(compared, /not judged: the Engine Output's record of the sweep could not be read/);
});

test("evidence: an Assessment without a guided-sim run is not judged, and not called unreadable", async () => {
  const { root, cleanupRoot } = await writeCorrectnessWorkspace();
  try {
    await rm(path.join(root, "sim"), { recursive: true });
    const model = await ingestAssessmentWorkspace({ campaignRoot: root });
    assert.equal(model.correctness?.guided_sim, null);
    const { context } = await read(path.join(EXAMPLE, "assessments/001"));
    const claimed = { ...context, breaches: [] };

    assert.match(renderAssessmentHtml("", model), /<h1>No invariant is judged yet<\/h1>/);
    const page = renderAssessmentHtml("", model, { context: claimed });
    assert.match(page, /<h1>No invariant could be judged<\/h1>/);
    assert.match(page, /no guided-sim run was assessed/);
    assert.doesNotMatch(page, /could not be read|Not readable/);

    const { guided_sim: _lost, ...correctness } = model.correctness!;
    const damaged = { ...model, correctness: correctness as typeof model.correctness };
    assert.match(renderAssessmentHtml("", damaged), /<h1>This Assessment&#39;s record of the run could not be read<\/h1>/);
  } finally {
    await rm(cleanupRoot, { recursive: true, force: true });
  }
});

test("evidence: a record that lost a field or a value is not held", async () => {
  const lost: Record<string, (facts: any) => void> = {
    "no missing_runs": (facts) => delete facts.value_outcomes.missing_runs,
    "no unfinished_runs": (facts) => delete facts.value_outcomes.values[2].unfinished_runs,
    "no last value": (facts) => facts.value_outcomes.values.pop(),
    "no values": (facts) => (facts.value_outcomes.values = []),
    "no record": (facts) => delete facts.value_outcomes,
    "no totals": (facts) => (facts.totals = null)
  };
  for (const [what, lose] of Object.entries(lost)) {
    const edit = (facts: any) => (lose(facts), facts);
    const one = await judged({ breaks: { [LTV]: [80] } }, { stops: [80] }, { after: edit });
    assert.equal(one.exitCode, 3, what);
    assert.equal(one.summary.fixed, 0, what);
    assert.doesNotMatch(one.title, /held at all/, what);
    const both = await judged({}, {}, { before: edit, after: edit });
    assert.equal(both.exitCode, 3, `${what}, on both sides`);
    // Without its totals the file is refused outright.
    if (both.gate.ok) assert.deepEqual(both.gate.data.invariants.not_judged, [COLLATERAL, LTV], what);
    else assert.equal(what, "no totals");
  }
});

test("evidence: a value where the run broke nothing is fixed, though the saved Assessment Context beside it still names its Breach", async () => {
  const cwd = await workspace();
  const saved = await deliver(cwd, "001", { breaks: { [LTV]: [80] }, unnamed: true });
  const rerun = await deliver(cwd, "002", { unnamed: true });
  await cp(path.join(cwd, saved, "assessment-context.json"), path.join(cwd, rerun, "assessment-context.json"));
  const { exitCode, stdout } = await drive(cwd, (io) => runDelta(saved, rerun, { json: true, failOnAddedBreach: true }, io));
  const changes = JSON.parse(stdout).data.breaches.changes.filter((change: any) => change.invariant === LTV);
  assert.deepEqual(changes.map((change: any) => [change.value, change.change, change.current]), [["80", "fixed", "held"]]);
  assert.equal(exitCode, 0, stdout);
});

test("evidence: a run the surface places at no value leaves an older Engine's Assessment not judged", async () => {
  // The run that broke LTV, the first at 80, recorded a value the sweep does not declare.
  const spec: AssessmentSpec = { breaks: { [LTV]: [80] }, breaksOnce: true };
  const claim: AssessmentSpec["claim"] = (context) => {
    context.breaches = [];
    for (const entry of context.invariants) entry.outcome = "held";
  };
  for (const unnamed of [true, false]) {
    const { exitCode, summary, gate, current } = await judged({ ...spec, unnamed }, { ...spec, unnamed, offGrid: [1, 3, 4], claim });
    assert.equal(summary.fixed, 0);
    assert.equal(exitCode, 3);
    assert.ok(!results(current, LTV).includes("held"), results(current, LTV).join());
    assert.equal(gate.error?.code, "validate_breach_unreported", JSON.stringify(gate));
    assert.match(gate.error.message, /broke in 1 of 6 runs/);
  }
});

test("evidence: a break only the end-of-run error names leaves every other invariant there not judged", async () => {
  const unnamed = "an invariant broke here, and the Engine Output does not say which";
  const alone: AssessmentSpec = { breaks: { [LTV]: [80] }, extra: ["no_bad_debt"], endErrors: true };
  const both: AssessmentSpec = { ...alone, breaks: { [LTV]: [80], [COLLATERAL]: [80] } };
  for (const spec of [alone, both]) {
    const { summary, current } = await judged(spec, { ...spec, unrecorded: [LTV] });
    assert.equal(summary.fixed, 0);
    assert.deepEqual(results(current, LTV), ["held", "held", unnamed]);
    assert.deepEqual(results(current, "no_bad_debt"), ["held", "held", unnamed]);
    assert.deepEqual(results(current, COLLATERAL), ["held", "held", spec === both ? "broke" : unnamed]);
  }
  const claim: AssessmentSpec["claim"] = (context) => {
    context.breaches = [];
    for (const entry of context.invariants) entry.outcome = "held";
  };
  const { gate } = await judged(alone, { ...alone, unrecorded: [LTV], claim });
  assert.equal(gate.error?.code, "validate_breach_unreported", JSON.stringify(gate));
});

test("evidence: a sweep of one value is judged like any other", async () => {
  const cwd = await workspace();
  for (const [name, unnamed] of [["001", true], ["002", false]] as const) {
    const one = await read(path.join(cwd, await deliver(cwd, name, { values: [80], unnamed })));
    for (const invariant of [LTV, COLLATERAL]) assert.deepEqual(results(one, invariant), ["held"]);
  }
  const short = await read(path.join(cwd, await deliver(cwd, "003", { values: [80], short: 1 })));
  assert.deepEqual(results(short, LTV), ["1 planned run is missing"]);
});

test("evidence: a documented Gap for an invariant the run does not have is the same Gap in both", async () => {
  const spec: AssessmentSpec = { extra: ["vault_solvent"], unfired: ["vault_solvent"], declared: [LTV, COLLATERAL] };
  const { summary, exitCode } = await judged(spec, spec);
  assert.equal(summary.same_gap, 3, JSON.stringify(summary));
  assert.equal(exitCode, 0);
});

/** A run with no sweep, whose program broke `LTV` in one of its two seeds. */
async function single(context: AssessmentContext, run: Partial<Parameters<typeof singleRunModel>[1]> = {}): Promise<Assessment> {
  const landed = { tx_outcomes: [{ label: "borrow", ok: true, instructions: ["borrow"] }] };
  const iterations = [landed, { ...landed, invariant_fires: [LTV] }];
  return { model: await singleRunModel(await workspace(), { evidence: { instructions: true, actors: true }, iterations, ...run }), context };
}

test("evidence: a name the run has no invariant for is not judged, and one of the simulation's own is", async () => {
  const own = "vault_covers_deposits";
  const cwd = await workspace();
  const rename = (context: any) => {
    for (const entry of context.invariants) if (entry.id === own) entry.id = "vault_covers_deposit";
  };
  const spec: AssessmentSpec = { extra: [own], declared: [LTV, COLLATERAL, own] };
  const right = await deliver(cwd, "001", spec);
  const other = await workspace();
  const wrong = await deliver(other, "001", { ...spec, claim: rename });
  assert.deepEqual(results(await read(path.join(cwd, right)), own), Array(3).fill("held"));
  const misnamed = await read(path.join(other, wrong));
  assert.deepEqual(results(misnamed, "vault_covers_deposit"), Array(3).fill("this run has no invariant with that name"));
  assert.deepEqual(results(misnamed, own), Array(3).fill("no Firing Check fired"), "the one it hides is still listed");
  const { stdout } = await drive(other, (io) => runValidate(wrong, { json: true }, io));
  assert.deepEqual(JSON.parse(stdout).data.invariants?.not_judged, ["vault_covers_deposit"], stdout);
  // Runtimes up to 0.13.0 do not list a simulation's own, so nothing can say the name is wrong.
  const older = await deliver(cwd, "002", { extra: [own] });
  assert.deepEqual(results(await read(path.join(cwd, older)), own), Array(3).fill("held"));
});

test("evidence: a run with no sweep where every transaction failed shows no fix", async () => {
  const cwd = await workspace();
  const { context } = await read(path.join(cwd, await deliver(cwd, "001")));
  const refused = { tx_outcomes: [{ label: "borrow", ok: false, error: "AccountNotFound", instructions: ["borrow"] }] };
  const after = await single(context, { iterations: [refused, refused], totals: { tx_success: 0, unexpected_errors: 2 } });
  const { summary, verdict } = compareBreaches(table(await single(context)), table(after));
  assert.equal(summary.fixed, 0);
  assert.equal(verdict, "not-judged");
  assert.equal(table(after).verdict, "not-judged");
});

// ---------------------------------------------------------------------------
// Any one change to a valid record
// ---------------------------------------------------------------------------

type Path = Array<string | number>;

/** Every field and list entry under `value`, itself left out. */
function* places(value: unknown, at: Path = []): Generator<Path> {
  if (value === null || typeof value !== "object") return;
  for (const key of Array.isArray(value) ? value.keys() : Object.keys(value)) {
    yield [...at, key];
    yield* places((value as any)[key], [...at, key]);
  }
}

/** Copies of `whole` with the one place at `at` removed, emptied or given another value. */
function* changed(whole: object, at: Path): Generator<{ what: string; copy: any }> {
  const edit = (what: string, apply: (holder: any, key: string | number) => void) => {
    const copy = structuredClone(whole) as any;
    apply(at.slice(0, -1).reduce((holder, key) => holder[key], copy), at[at.length - 1]!);
    return { what: `${at.join(".")} ${what}`, copy };
  };
  yield edit("removed", (holder, key) => (Array.isArray(holder) ? holder.splice(key as number, 1) : delete holder[key]));
  const now = at.reduce((holder, key) => holder[key], whole as any);
  const others: unknown[] =
    typeof now === "number"
      ? [0, 1, now - 1, now + 1, now * 2]
      : typeof now === "string"
        ? ["", `${now}x`, COLLATERAL, LTV]
        : typeof now === "boolean"
          ? [!now]
          : now === null
            ? [0, "x"]
            : [Array.isArray(now) ? [] : {}];
  for (const other of [null, ...others]) {
    if (other !== now) yield edit(`= ${JSON.stringify(other)}`, (holder, key) => (holder[key] = other));
  }
}

/** The parts of an Engine Output, and of an Assessment Context, that a verdict rests on. */
const RESTS_ON = {
  model: ["value_outcomes", "surface.axes", "surface.cells", "totals", "scope.step_checks", "scope.instructions_exercised", "correctness", "tested"],
  context: ["invariants", "gaps", "breaches"]
};

const FAILING = ["added", "broke_not_judged_before", "no_longer_judged", "never_judged"];

function favourable({ rows, verdict }: BreachTable): { held: Set<string>; clear: boolean } {
  return {
    held: new Set(rows.flatMap((row) => row.cells.flatMap((cell, index) => (cell.state === "held" ? [`${row.invariant} #${index}`] : [])))),
    clear: verdict === "held"
  };
}

test("evidence: removing or changing any one field never makes a result more favourable", async () => {
  const cwd = await workspace();
  const specs: Record<string, AssessmentSpec> = {
    breaks: { breaks: { [LTV]: [90, 80] }, extra: ["no_bad_debt"], endErrors: true },
    once: { breaks: { [LTV]: [90, 80], [COLLATERAL]: [80] }, breaksOnce: true, stepChecked: true },
    stops: { breaks: { [LTV]: [90] }, stops: [90, 80] },
    missing: { missing: 1 },
    short: { short: 1 },
    unread: { unread: COLLATERAL },
    gap: { unfired: [LTV] },
    "own invariants": { breaks: { [LTV]: [80] }, extra: ["vault_covers_deposits"], declared: [LTV, COLLATERAL, "vault_covers_deposits"] },
    "one value": { values: [80] },
    "error text": { breaks: { [LTV]: [80], [COLLATERAL]: [80] }, extra: ["no_bad_debt"], endErrors: true, unrecorded: [LTV] },
    "off the grid": { breaks: { [LTV]: [80] }, breaksOnce: true, offGrid: [4] },
    "older Engine, one value": { values: [80], unnamed: true },
    "older Engine, off the grid": { breaks: { [LTV]: [80] }, breaksOnce: true, offGrid: [4], unnamed: true },
    "older Engine": { breaks: { [LTV]: [80] }, unnamed: true },
    "older Engine, short": { short: 1, unnamed: true }
  };
  const valid: Record<string, Assessment> = {
    "the example": await read(path.join(EXAMPLE, "assessments/001")),
    "the example of 0.13.0": await read(path.join(REPO, "cli/test/fixtures/assessment-0.13.0"))
  };
  for (const [index, [name, spec]] of Object.entries(specs).entries()) {
    valid[name] = await read(path.join(cwd, await deliver(cwd, String(index + 1).padStart(3, "0"), spec)));
  }
  valid["no sweep"] = await single(valid.breaks!.context);
  valid["one run"] = await single(valid.breaks!.context, { iterations: [{ tx_outcomes: [{ label: "borrow", ok: true, instructions: ["borrow"] }] }] });
  valid["no sweep, one stopped"] = await single(valid.breaks!.context, {
    iterations: [{}, { status: "failed", error: "boom" }],
    totals: { errors: 1 }
  });

  let tried = 0;
  for (const [name, assessment] of Object.entries(valid)) {
    const whole = table(assessment);
    const base = favourable(whole);
    // Where the run does not list the simulation's own invariants, a renamed one reads as one of them; the one it hides stays open.
    const record = assessment.model.value_outcomes ?? assessment.model.correctness?.guided_sim?.value_outcomes;
    const lists = record?.invariants_complete === true;
    const known = whole.rows.map((row) => row.invariant);
    const against = Object.entries(valid)
      .map(([beside, entry]) => ({ beside, other: table(entry) }))
      .filter(({ other }) => other.axes.join() === whole.axes.join())
      .map(({ beside, other }) => ({ beside, other, asCurrent: compareBreaches(other, whole), asPrevious: compareBreaches(whole, other) }));
    for (const part of ["model", "context"] as const) {
      for (const at of places(assessment[part])) {
        const under = `${at.join(".")}.`;
        // The other figures of a cell say nothing about what broke.
        if (under.includes(".metrics.") || !RESTS_ON[part].some((prefix) => under.startsWith(`${prefix}.`))) continue;
        for (const { what, copy } of changed(assessment[part], at)) {
          // A file the schema refuses never gets this far.
          if (part === "context" && !AssessmentContextSchema.safeParse(copy).success) continue;
          const now = table({ ...assessment, [part]: copy });
          const { held, clear } = favourable(now);
          const where = `${name}: ${part}.${what}`;
          const counted = part === "model" ? (copy as any).totals?.invariant_failed_runs : 0;
          if (Number.isInteger(counted) && counted > 0) assert.ok(now.broken.runs > 0, `${where} hides the ${counted} runs the totals count as broken`);
          tried += 1;
          for (const cell of held) assert.ok(base.held.has(cell) || (!lists && !known.includes(cell.split(" #")[0]!)), `${where} makes ${cell} held`);
          assert.ok(base.clear || !clear, `${where} makes the whole Assessment held`);
          for (const { beside, other, asCurrent, asPrevious } of against) {
            const current = compareBreaches(other, now);
            assert.ok(current.summary.fixed <= asCurrent.summary.fixed, `${where} adds a fix since ${beside}`);
            assert.ok(current.verdict !== "clear" || asCurrent.verdict === "clear", `${where} makes the comparison with ${beside} pass`);
            const previous = compareBreaches(now, other);
            // An invariant the current Assessment lacks leaves no trace once the previous one, the only one to name it, loses the
            // name; the digest covers its Engine Output, and nothing covers its Context.
            // That may hide only an invariant that never broke, and no change to one still named.
            const named = new Set([...now.rows, ...other.rows].map((row) => row.invariant));
            const lost = whole.rows.filter((row) => !named.has(row.invariant));
            if (lost.length > 0) {
              const failing = (entry: { invariant: string; change: string }) => named.has(entry.invariant) && FAILING.includes(entry.change);
              assert.ok(!lost.some((row) => row.cells.some((cell) => cell.state === "broke")), `${where} loses a break since ${beside}`);
              assert.ok(previous.verdict !== "clear" || !asPrevious.changes.some(failing), `${where} hides a change with ${beside}`);
              continue;
            }
            assert.ok(previous.verdict !== "clear" || asPrevious.verdict === "clear", `${where}, in the previous Assessment, makes the comparison with ${beside} pass`);
          }
        }
      }
    }
  }
  assert.ok(tried > 5000, `only ${tried} changes were tried`);
});
