// A break the run counted is never passed over by the gate because of a Gap
// for something else. Every Assessment here is written by the commands.

import test from "node:test";
import assert from "node:assert/strict";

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
  }
  const open = { [LTV]: gap, debt_below_collateral: gap };
  assert.equal((await gate(open, true)).exitCode, 0, "nothing is claimed about any invariant, so none of the claims is wrong");

  // This Engine names the one that broke, so a Gap for that one is enough and one for the other is not.
  assert.equal((await gate({ [LTV]: gap, debt_below_collateral: held }, false)).exitCode, 0);
  assert.equal((await gate({ [LTV]: held, debt_below_collateral: gap }, false)).exitCode, 1);
});
