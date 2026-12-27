// A break the run counted is never passed over: not by the gate because of a
// Gap for something else, and not by the verdict or the Markdown of a run
// without a sweep. Every Assessment here is written by the commands.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { runAssess } from "../src/commands/assess.js";
import { runValidate } from "../src/commands/validate.js";
import { deliver, drive, workspace, type Context } from "./swept-workspace.js";

const LTV = "debt_below_max_borrow";

/** Break one invariant at one price, report no Breach, and give each invariant the outcome `claimed` says. */
async function gate(claimed: Record<string, { outcome: "held" | "gap"; firing_check: "fired" | "did-not-fire" }>, surfacedBy013: boolean) {
  const cwd = await workspace();
  const claim = (context: Context) => {
    context.breaches = [];
    for (const entry of context.invariants) {
      Object.assign(entry, claimed[entry.id]);
      if (entry.outcome === "gap") context.gaps.push({ subject: entry.id, reason: "not settled", unblock: "seed the field" });
    }
  };
  const dir = await deliver(cwd, "001", { breaks: { [LTV]: [80] }, surfacedBy013, claim });
  const { exitCode, stdout } = await drive(cwd, (io) => runValidate(dir, { json: true }, io));
  return { exitCode, codes: (JSON.parse(stdout).data?.problems ?? []).map((entry: { code: string }) => entry.code), stdout };
}

test("validate: a Gap for one invariant does not excuse a break when another is reported as held", async () => {
  const held = { outcome: "held", firing_check: "fired" } as const;
  const gap = { outcome: "gap", firing_check: "did-not-fire" } as const;
  // A surface of Engine 0.13.0 counts the break and does not say which invariant broke.
  for (const claimed of [
    { [LTV]: held, debt_below_collateral: held },
    { [LTV]: held, debt_below_collateral: gap },
    { [LTV]: gap, debt_below_collateral: held },
    { [LTV]: { ...gap, firing_check: "fired" as const }, debt_below_collateral: gap }
  ]) {
    const { exitCode, codes, stdout } = await gate(claimed, true);
    assert.equal(exitCode, 1, JSON.stringify(claimed));
    assert.deepEqual(codes, ["validate_breach_unreported"], JSON.stringify(claimed));
    assert.match(stdout, /reports no Breach, but the run shows an invariant broke at oracle_price 80 in 2 of 2 runs/);
    // An invariant that breaks on its own can never pass its Firing Check, so the way out has to be the name.
    assert.match(stdout, /run `riptide sim surface` on that run again with this Engine, then `riptide assess`/);
  }
  const open = { [LTV]: gap, debt_below_collateral: gap };
  assert.equal((await gate(open, true)).exitCode, 0, "nothing is claimed about any invariant, so none of the claims is wrong");

  // Surfaced again by this Engine, as the refusal says, the one that broke is named, so a Gap for that one is enough and one for the other is not.
  assert.equal((await gate({ [LTV]: gap, debt_below_collateral: held }, false)).exitCode, 0);
  assert.equal((await gate({ [LTV]: held, debt_below_collateral: gap }, false)).exitCode, 1);
});

/** Assess one run of two iterations with no sweep; `fires` are the invariants the second one broke. */
async function assessRun(fires: string[], verdict?: string, failed: { unexpected_errors?: number; panics?: number; status?: string } = {}) {
  const cwd = await workspace();
  const tx_outcomes = [{ label: "borrow", ok: true, instructions: ["borrow"], actor: "borrower" }];
  const iteration = (index: number, invariant_fires: string[]) => ({
    iteration: index,
    seed: String(index).padStart(64, "0"),
    status: "passed",
    error: null,
    panic: false,
    flow_counts: { borrow: 1 },
    flow_trace: [],
    tx_outcomes,
    ...(invariant_fires.length > 0 ? { invariant_fires } : {})
  });
  await mkdir(path.join(cwd, ".riptide/sim/artifacts/main"), { recursive: true });
  await writeFile(
    path.join(cwd, ".riptide/sim/artifacts/main/guided-sim-run.json"),
    JSON.stringify({
      schema_version: 1,
      status: failed.status ?? "passed",
      iterations_requested: 2,
      flows_per_iteration: 1,
      base_seed: "0".repeat(64),
      retained_failing_seed: null,
      evidence: { instructions: true, actors: true },
      totals: { iterations: 2, flows: 2, tx_success: 2, expected_errors: 0, unexpected_errors: failed.unexpected_errors ?? 0, compute_units: 0, service_ticks: 0, errors: failed.unexpected_errors ?? 0, panics: failed.panics ?? 0 },
      iterations: [iteration(0, []), iteration(1, fires)]
    })
  );
  const input = path.join(cwd, "input.json");
  await writeFile(input, JSON.stringify(verdict ? { verdict } : {}));
  const { exitCode, stdout } = await drive(cwd, (io) => runAssess(".riptide", { json: true, out: "out", input }, io));
  assert.equal(exitCode, 0, stdout);
  return {
    verdict: JSON.parse(await readFile(path.join(cwd, "out/assessment.json"), "utf8")).verdict,
    markdown: await readFile(path.join(cwd, "out/assessment.md"), "utf8")
  };
}

test("assess: a run without a sweep in which an invariant broke is never ready to send, derived or declared", async () => {
  for (const declared of [undefined, "ready_to_send"]) {
    const { verdict, markdown } = await assessRun([LTV], declared);
    assert.equal(verdict.value, "blocked", `declared ${declared}`);
    assert.match(verdict.rationale, /An invariant broke in 1 of 2 run\(s\): `debt_below_max_borrow`/);
    assert.match(markdown, /\*\*Verdict:\*\* blocked/);
    assert.doesNotMatch(markdown, /ready.to.send/i);
  }
  assert.equal((await assessRun([])).verdict.value, "ready_to_send", "a run that broke nothing reads as before");
  assert.equal((await assessRun([LTV], "needs_fix")).verdict.value, "needs_fix", "any other declared verdict stands");
});

test("assess: the Markdown of a run without a sweep names the invariant that broke, and nowhere says none did", async () => {
  const { markdown } = await assessRun([LTV, "no_bad_debt"]);
  assert.match(markdown, /An invariant broke in 1 of 2 run\(s\): `debt_below_max_borrow`, `no_bad_debt`/);
  assert.doesNotMatch(markdown, /breach was observed|No accounting drift|No finding under|invariant holds|No hot region was recorded|No unexpected error or panic was observed/i);
  const clean = (await assessRun([])).markdown;
  assert.match(clean, /or accounting-invariant breach was observed/);
  assert.match(clean, /No accounting drift/);
});

test("assess: a sweep in which an invariant broke is not ready to send when the caller declares it", async () => {
  const cwd = await workspace();
  await deliver(cwd, "001", { breaks: { [LTV]: [80] } });
  const verdictOf = async (verdict?: "ready_to_send" | "blocked") => {
    const out = verdict ?? "derived";
    const { exitCode, stdout } = await drive(cwd, (io) => runAssess(".riptide", { json: true, out, ...(verdict ? { verdict } : {}) }, io));
    assert.equal(exitCode, 0, stdout);
    return JSON.parse(await readFile(path.join(cwd, out, "assessment.json"), "utf8")).verdict;
  };
  const derived = await verdictOf();
  assert.equal(derived.value, "needs_campaign_tuning");
  assert.deepEqual(await verdictOf("ready_to_send"), derived, "the declared verdict gives way to the derived one");
  assert.equal((await verdictOf("blocked")).source, "declared");
});

test("assess: a declared ready_to_send does not stand on runs with an unexpected error, a panic or a failed status", async () => {
  for (const failed of [{ unexpected_errors: 1 }, { panics: 1 }, { status: "failed" }]) {
    const derived = (await assessRun([], undefined, failed)).verdict;
    assert.equal(derived.value, "blocked");
    assert.doesNotMatch((await assessRun([], undefined, failed)).markdown, /breach was observed/, JSON.stringify(failed));
    assert.deepEqual((await assessRun([], "ready_to_send", failed)).verdict, derived, JSON.stringify(failed));
  }
  const clean = (await assessRun([], "ready_to_send")).verdict;
  assert.deepEqual([clean.value, clean.source], ["ready_to_send", "declared"], "it stands where nothing went wrong");

  const cwd = await workspace();
  await deliver(cwd, "001", { stops: [80] });
  const { exitCode, stdout } = await drive(cwd, (io) => runAssess(".riptide", { json: true, out: "out", verdict: "ready_to_send" }, io));
  assert.equal(exitCode, 0, stdout);
  const { verdict } = JSON.parse(await readFile(path.join(cwd, "out/assessment.json"), "utf8"));
  assert.equal(verdict.value, "blocked");
  assert.match(verdict.rationale, /1 setup error\(s\)/);
});
