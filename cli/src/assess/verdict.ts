// The one place that decides what a run showed. The report page, the Breach
// comparison, its exit status and the gate all read their words from here, so
// none of them can call something held that another calls not judged.
//
// The rule: an invariant held at a tested value only when its Firing Check
// fired, every run there finished and could read it, and no run of the sweep is
// missing. A value, or a whole Assessment, is clear only when that is true of
// every invariant. Anything short of it is not judged.

/** What the Engine Output and the Assessment Context show about one invariant at one tested value. */
export interface Evidence {
  /**
   * `yes` and `no` when the Engine Output settles whether this invariant broke
   * here; `unnamed` when something broke and which one is not recorded;
   * `unrecorded` when it does not say whether anything broke.
   */
  broke: "yes" | "no" | "unnamed" | "unrecorded";
  /** Whether the invariant was shown to fire on an injected violation; null when that is not in yet. */
  fired: boolean | null;
  /** Runs recorded at this value. */
  runs: number;
  /** How many of them did not finish; null when some run did not and where is not recorded. */
  unfinished: number | null;
  /** Runs that could not read what the invariant needs. */
  unread: number;
  /** Planned runs that no tested value accounts for. */
  missing: number;
}

export type Judgement = { state: "broke" } | { state: "held" } | { state: "not-judged"; why: string };

export function judge(evidence: Evidence): Judgement {
  const { broke, fired, runs, unfinished, unread, missing } = evidence;
  if (broke === "yes") return { state: "broke" };
  const why =
    broke === "unnamed"
      ? "an invariant broke here, and the Engine Output does not say which"
      : fired === null
        ? "Firing Check not recorded here"
        : !fired
          ? "no Firing Check fired"
          : broke === "unrecorded"
            ? "which invariants broke is not recorded here"
            : runs === 0
              ? "no run is recorded here"
              : unfinished === null
                ? "some runs of the sweep did not finish"
                : unfinished > 0
                  ? `${unfinished} of ${runs} runs did not finish`
                  : missing > 0
                    ? `${missing} planned ${missing === 1 ? "run is" : "runs are"} missing`
                    : unread > 0
                      ? `could not be read in ${unread} of ${runs} runs`
                      : null;
  return why === null ? { state: "held" } : { state: "not-judged", why };
}

export type Verdict = "broke" | "held" | "not-judged";

/** Several judgements as one: a break anywhere is a break, and held needs every one of them. */
export function judgeAll(judgements: Array<{ state: Verdict }>): Verdict {
  if (judgements.some((entry) => entry.state === "broke")) return "broke";
  return judgements.length > 0 && judgements.every((entry) => entry.state === "held") ? "held" : "not-judged";
}

/**
 * What changed for one invariant at one tested value. Only `added`, `fixed`
 * and `unchanged` compare two judged results; the other kinds say which side
 * was not judged. Held on both sides is no change, and null.
 */
export const CHANGE_KINDS = [
  "added",
  "broke_not_judged_before",
  "no_longer_judged",
  "never_judged",
  "fixed",
  "unchanged",
  "held_not_judged_before"
] as const;

export type ChangeKind = (typeof CHANGE_KINDS)[number];

export function judgeChange(previous: { state: Verdict }, current: { state: Verdict }): ChangeKind | null {
  const kinds: Record<Verdict, Record<Verdict, ChangeKind | null>> = {
    held: { broke: "added", held: null, "not-judged": "no_longer_judged" },
    broke: { broke: "unchanged", held: "fixed", "not-judged": "no_longer_judged" },
    "not-judged": { broke: "broke_not_judged_before", held: "held_not_judged_before", "not-judged": "never_judged" }
  };
  return kinds[previous.state][current.state];
}

/**
 * The comparison as one answer. `added` and `broke-now` are Breaches the
 * previous Assessment does not show; `not-judged` means the current one leaves
 * a result open, so it cannot say that no Breach was added.
 */
export type ComparisonVerdict = "added" | "broke-now" | "not-judged" | "clear";

export function judgeComparison(summary: Record<ChangeKind, number>): ComparisonVerdict {
  if (summary.added > 0) return "added";
  if (summary.broke_not_judged_before > 0) return "broke-now";
  return summary.no_longer_judged + summary.never_judged > 0 ? "not-judged" : "clear";
}
