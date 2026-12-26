// The rule every output reads its verdict from. What a run has to record for
// the rule to see it is tested from files, in evidence.test.ts.

import test from "node:test";
import assert from "node:assert/strict";

import { judge, judgeAll, judgeChange, judgeComparison, CHANGE_KINDS, type ChangeKind, type Evidence, type Judgement } from "../src/assess/verdict.js";

const HELD: Evidence = { broke: false, blocked: null, open: null, fired: true, gap: null };

test("verdict: an invariant is held only when nothing at all stands against it", () => {
  assert.deepEqual(judge(HELD), { state: "held" });
  const against: Array<Partial<Evidence>> = [
    { blocked: "2 of 4 runs did not finish" },
    { open: "could not be judged in 1 of 4 runs" },
    { fired: false },
    { fired: null },
    { gap: { reason: "its account never exists" } },
    { gap: { reason: null } }
  ];
  for (const one of against)
    for (const other of [{}, ...against]) {
      const judged = judge({ ...HELD, ...other, ...one });
      assert.ok(judged.state === "not-judged" && judged.why.length > 0, JSON.stringify({ ...other, ...one }));
      assert.equal(judge({ ...HELD, ...other, ...one, broke: true }).state, "broke", "a recorded break stays a break");
    }
});

test("verdict: a Gap is the reason only when nothing else blocks the result, and only when it is documented", () => {
  const gap = { reason: "its account never exists" };
  const reasonOf = (evidence: Partial<Evidence>) => {
    const judged = judge({ ...HELD, ...evidence });
    return judged.state === "not-judged" ? judged.gap : assert.fail(judged.state);
  };
  assert.equal(reasonOf({ gap, fired: false, open: "could not be judged in 4 of 4 runs" }), gap.reason);
  assert.equal(reasonOf({ gap, blocked: "1 planned run is missing" }), null);
  assert.equal(reasonOf({ gap: { reason: null } }), null);
  assert.equal(reasonOf({ fired: false }), null);
});

const open = (gap: string | null): Judgement => ({ state: "not-judged", why: "a reason", gap });
const RESULTS: Record<string, Judgement> = {
  broke: { state: "broke" },
  held: { state: "held" },
  open: open(null),
  gap: open("its account never exists"),
  other: open("its field is not decoded")
};

test("verdict: several results are held only when every one is, and none at all is not judged", () => {
  assert.equal(judgeAll([]), "not-judged");
  assert.equal(judgeAll([RESULTS.held!, RESULTS.held!]), "held");
  assert.equal(judgeAll([RESULTS.held!, RESULTS.open!]), "not-judged");
  assert.equal(judgeAll([RESULTS.held!, RESULTS.gap!]), "not-judged");
  assert.equal(judgeAll([RESULTS.open!, RESULTS.broke!, RESULTS.held!]), "broke");
});

test("verdict: added and fixed need both sides judged, and only the same documented Gap on both sides may stay open", () => {
  const none = Object.fromEntries(CHANGE_KINDS.map((kind) => [kind, 0])) as Record<ChangeKind, number>;
  const expected: Array<[string, string, ChangeKind | null, string]> = [
    ["held", "broke", "added", "added"],
    ["held", "held", null, "clear"],
    ["held", "open", "no_longer_judged", "not-judged"],
    ["held", "gap", "no_longer_judged", "not-judged"],
    ["broke", "broke", "unchanged", "clear"],
    ["broke", "held", "fixed", "clear"],
    ["broke", "open", "no_longer_judged", "not-judged"],
    ["broke", "gap", "no_longer_judged", "not-judged"],
    ["open", "broke", "broke_not_judged_before", "broke-now"],
    ["gap", "broke", "broke_not_judged_before", "broke-now"],
    ["open", "held", "held_not_judged_before", "clear"],
    ["gap", "held", "held_not_judged_before", "clear"],
    ["open", "open", "never_judged", "not-judged"],
    ["open", "gap", "never_judged", "not-judged"],
    ["gap", "open", "never_judged", "not-judged"],
    ["gap", "other", "never_judged", "not-judged"],
    ["gap", "gap", "same_gap", "clear"]
  ];
  for (const [was, now, kind, verdict] of expected) {
    const change = judgeChange(RESULTS[was]!, RESULTS[now]!);
    assert.equal(change, kind, `${was} then ${now}`);
    assert.equal(judgeComparison(change ? { ...none, [change]: 1 } : none), verdict, `${was} then ${now}`);
  }
});
