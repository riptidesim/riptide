// The rule every output reads its verdict from, over every combination of what
// a run can record: whether the invariant broke, its Firing Check, runs that
// did not finish, runs that could not read it, and runs that are missing.

import test from "node:test";
import assert from "node:assert/strict";

import { judge, judgeAll, judgeChange, judgeComparison, CHANGE_KINDS, type ChangeKind, type Evidence, type Verdict } from "../src/assess/verdict.js";

function* everyEvidence(): Generator<Evidence> {
  for (const broke of ["yes", "no", "unnamed", "unrecorded"] as const)
    for (const fired of [true, false, null])
      for (const runs of [0, 1, 4])
        for (const unfinished of [0, 1, 4, null])
          for (const unread of [0, 1])
            for (const missing of [0, 3]) yield { broke, fired, runs, unfinished, unread, missing };
}

test("verdict: held only when it could have fired, every planned run is there, finished and read it", () => {
  let held = 0;
  let seen = 0;
  for (const evidence of everyEvidence()) {
    seen += 1;
    const { state } = judge(evidence);
    const complete =
      evidence.fired === true && evidence.runs > 0 && evidence.unfinished === 0 && evidence.unread === 0 && evidence.missing === 0;
    const expected: Verdict = evidence.broke === "yes" ? "broke" : evidence.broke === "no" && complete ? "held" : "not-judged";
    assert.equal(state, expected, JSON.stringify(evidence));
    if (state === "held") held += 1;
  }
  assert.equal(seen, 576);
  assert.equal(held, 2, "one and four clean runs are the only evidence that holds");
});

test("verdict: whatever is not judged says why", () => {
  for (const evidence of everyEvidence()) {
    const judged = judge(evidence);
    if (judged.state === "not-judged") assert.ok(judged.why.length > 0, JSON.stringify(evidence));
  }
});

const STATES: Verdict[] = ["broke", "held", "not-judged"];

test("verdict: several results are held only when every one is, and none at all is not judged", () => {
  assert.equal(judgeAll([]), "not-judged");
  for (const a of STATES)
    for (const b of STATES) {
      const expected = [a, b].includes("broke") ? "broke" : a === "held" && b === "held" ? "held" : "not-judged";
      assert.equal(judgeAll([{ state: a }, { state: b }]), expected, `${a}, ${b}`);
    }
});

test("verdict: added and fixed need both sides judged, and only a current result that is judged can be clear", () => {
  const none = Object.fromEntries(CHANGE_KINDS.map((kind) => [kind, 0])) as Record<ChangeKind, number>;
  const table: Record<string, [ChangeKind | null, string]> = {
    "held broke": ["added", "added"],
    "held held": [null, "clear"],
    "held not-judged": ["no_longer_judged", "not-judged"],
    "broke broke": ["unchanged", "clear"],
    "broke held": ["fixed", "clear"],
    "broke not-judged": ["no_longer_judged", "not-judged"],
    "not-judged broke": ["broke_not_judged_before", "broke-now"],
    "not-judged held": ["held_not_judged_before", "clear"],
    "not-judged not-judged": ["never_judged", "not-judged"]
  };
  for (const was of STATES)
    for (const now of STATES) {
      const [kind, verdict] = table[`${was} ${now}`]!;
      const change = judgeChange({ state: was }, { state: now });
      assert.equal(change, kind, `${was} then ${now}`);
      assert.equal(judgeComparison(change ? { ...none, [change]: 1 } : none), verdict, `${was} then ${now}`);
    }
});
