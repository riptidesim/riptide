// The gate holds what an Assessment Context says about each invariant to what
// the run recorded: a break is never reported as held, and a Breach is never
// reported where nothing broke.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { ASSESSMENT_CONTEXT_FILE, checkContext } from "../src/assess/context.js";
import { checkBreachEvidence } from "../src/assess/breach-evidence.js";
import { ingestAssessmentWorkspace } from "../src/assess/model.js";
import type { CommandError } from "../src/contract/index.js";
import { runValidate } from "../src/commands/validate.js";
import { AXIS, deliver, drive, workspace, type AssessmentSpec, type Context } from "./swept-workspace.js";

const BROKEN = "debt_below_max_borrow";
const OTHER = "debt_below_collateral";

async function gate(spec: AssessmentSpec): Promise<{ codes: string[]; message: string; data: any }> {
  const cwd = await workspace();
  const dir = await deliver(cwd, "001", spec);
  const { exitCode, stdout } = await drive(cwd, (io) => runValidate(dir, { json: true }, io));
  const envelope = JSON.parse(stdout);
  assert.equal(exitCode, envelope.ok ? 0 : 1);
  const problems: Array<{ code: string; message: string }> = envelope.data?.problems ?? [];
  return { codes: problems.map((entry) => entry.code), message: problems.map((entry) => entry.message).join("\n"), data: envelope.data };
}

/** Report `invariant` with `outcome` and no Breach. */
const report = (invariant: string, outcome: string) => (context: Context) => {
  context.breaches = context.breaches.filter((breach) => breach.invariant_id !== invariant);
  for (const entry of context.invariants) if (entry.id === invariant) entry.outcome = outcome;
};

test("validate: an invariant reported as held that broke in the run is refused, with the value and what the run shows", async () => {
  const { codes, message } = await gate({ breaks: { [BROKEN]: [90, 80] }, claim: report(BROKEN, "held") });
  assert.deepEqual(codes, ["validate_breach_unreported"]);
  assert.match(message, /"debt_below_max_borrow" as held, but the run shows it broke at oracle_price 90 in 2 of 2 runs and at oracle_price 80 in 2 of 2 runs/);
});

test("validate: an invariant that broke and is left out, or called a Gap though its Firing Check fired, is refused", async () => {
  const omitted = await gate({
    extra: ["no_bad_debt"],
    breaks: { no_bad_debt: [80] },
    claim: (context) => {
      context.invariants = context.invariants.filter((entry) => entry.id !== "no_bad_debt");
      context.breaches = [];
    }
  });
  assert.deepEqual(omitted.codes, ["validate_breach_unreported"]);
  assert.match(omitted.message, /leaves out invariant "no_bad_debt"/);

  const gap = await gate({
    breaks: { [BROKEN]: [80] },
    claim: (context) => {
      report(BROKEN, "gap")(context);
      context.gaps.push({ subject: BROKEN, reason: "unclear", unblock: "a rerun" });
    }
  });
  assert.deepEqual(gap.codes, ["validate_breach_unreported"]);
});

test("validate: an invariant with no Firing Check stays a Gap even where it broke", async () => {
  const { codes } = await gate({ breaks: { [BROKEN]: [80] }, unfired: [BROKEN], claim: report(BROKEN, "gap") });
  assert.deepEqual(codes, []);
});

test("validate: a Breach the run does not show is refused", async () => {
  const at = (value: number) => (context: Context) => {
    const breach = context.breaches[0]!;
    breach.replay_command = breach.replay_command.replace(`${AXIS}=80`, `${AXIS}=${value}`);
    breach.coordinate = { [AXIS]: value };
  };
  const elsewhere = await gate({ breaks: { [BROKEN]: [80] }, claim: at(90) });
  assert.deepEqual(elsewhere.codes, ["validate_breach_unevidenced"]);
  assert.match(elsewhere.message, /at oracle_price 90, but the run shows it broke only at oracle_price 80 in 2 of 2 runs/);

  const untested = await gate({ breaks: { [BROKEN]: [80] }, claim: at(70) });
  assert.deepEqual(untested.codes, ["validate_breach_unevidenced"]);
  assert.match(untested.message, /at oracle_price 70, a value the run did not test/);

  const invented = await gate({
    breaks: { [BROKEN]: [80] },
    claim: (context) => {
      context.breaches.push({ ...context.breaches[0]!, invariant_id: OTHER });
      for (const entry of context.invariants) entry.outcome = "breached";
    }
  });
  assert.deepEqual(invented.codes, ["validate_breach_unevidenced"]);
  assert.match(invented.message, /"debt_below_collateral".*but the run shows it never broke/);
});

test("validate: a Breach at a seed that did not break is refused when only one run broke there", async () => {
  const spec = { breaks: { [BROKEN]: [80] }, breaksOnce: true };
  assert.deepEqual((await gate(spec)).codes, []);
  const { codes, message } = await gate({
    ...spec,
    claim: (context) => {
      const breach = context.breaches[0]!;
      const other = "f".repeat(64);
      breach.replay_command = breach.replay_command.replace(breach.seed, other);
      breach.seed = other;
    }
  });
  assert.deepEqual(codes, ["validate_breach_unevidenced"]);
  assert.match(message, /broke there at another seed/);
});

test("validate: where the Engine Output does not name invariants, the gate says what was not judged and refuses only what is contradicted", async () => {
  const breaks = { [BROKEN]: [80] };
  const honest = await gate({ breaks, unnamed: true });
  assert.deepEqual(honest.codes, []);
  assert.deepEqual(honest.data.invariants.not_judged, [OTHER], "something broke at 80, and the run does not say it was not this one");
  assert.deepEqual((await gate({ breaks })).data.invariants.not_judged, []);

  const silent = await gate({ breaks, unnamed: true, claim: report(BROKEN, "held") });
  assert.deepEqual(silent.codes, ["validate_breach_unreported"]);
  assert.match(silent.message, /reports no Breach, but the run shows an invariant broke at oracle_price 80 in 2 of 2 runs/);

  const quietValue = await gate({
    breaks,
    unnamed: true,
    claim: (context) => {
      context.breaches[0]!.coordinate = { [AXIS]: 90 };
      context.breaches[0]!.replay_command = context.breaches[0]!.replay_command.replace(`${AXIS}=80`, `${AXIS}=90`);
    }
  });
  assert.deepEqual(quietValue.codes, ["validate_breach_unevidenced"]);
  assert.match(quietValue.message, /at oracle_price 90, but the run shows no invariant broke there/);
});

test("validate: checks after every flow step name a broken invariant even without the per-value record", async () => {
  const { codes, message } = await gate({
    breaks: { [BROKEN]: [80], [OTHER]: [80] },
    stepChecked: true,
    unnamed: true,
    claim: report(OTHER, "held")
  });
  assert.deepEqual(codes, ["validate_breach_unreported"]);
  assert.match(message, /"debt_below_collateral" as held, but the run shows it broke in 2 of 6 runs/);
});

/** What the gate says about a run without a sweep, whose Assessment Context reports `BROKEN` with `outcome`. */
async function singleRun(outcome: string, iteration: object, evidence?: object): Promise<string[]> {
  const cwd = await workspace();
  const dir = await deliver(cwd, "001", { claim: report(BROKEN, outcome) });
  const root = path.join(cwd, "single");
  await mkdir(path.join(root, "sim", "artifacts", "main"), { recursive: true });
  await writeFile(
    path.join(root, "sim", "artifacts", "main", "guided-sim-run.json"),
    JSON.stringify({
      status: "failed",
      base_seed: "1337",
      flows_per_iteration: 1,
      ...(evidence ? { evidence } : {}),
      totals: { iterations: 1, flows: 1, tx_success: 1, expected_errors: 0, unexpected_errors: 0, errors: 1, panics: 0 },
      iterations: [{ iteration: 0, seed: "00", status: "failed", error: "violated", ...iteration }]
    })
  );
  const problems: CommandError[] = [];
  const context = await checkContext({ dir: path.join(cwd, dir), label: dir, rerun: "then rerun" }, problems, 20);
  assert.ok(context, await readFile(path.join(cwd, dir, ASSESSMENT_CONTEXT_FILE), "utf8"));
  checkBreachEvidence(await ingestAssessmentWorkspace({ campaignRoot: root }), context, "then rerun", problems);
  return problems.map((problem) => problem.message);
}

test("validate: a run without a sweep is held to what it recorded too", async () => {
  const [message, ...rest] = await singleRun("held", { invariant_fires: [BROKEN] });
  assert.match(message!, /"debt_below_max_borrow" as held, but the run shows it broke in 1 of 1 runs/);
  assert.deepEqual(rest, []);
  assert.deepEqual(await singleRun("held", {}, { instructions: true, actors: true }), []);
  assert.deepEqual(await singleRun("held", {}), [], "a runtime that did not record breaks contradicts nothing");
});
