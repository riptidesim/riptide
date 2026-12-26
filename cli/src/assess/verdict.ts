// The one place that decides what a run showed. The report page, the Breach
// comparison, its exit status and the gate all read their words from here, so
// none of them can call something held that another calls not judged.
//
// The rule: an invariant held at a tested value only when its Firing Check
// fired, the Assessment does not call it a Gap, and nothing in the Engine
// Output leaves it open there. A value, or a whole Assessment, is clear only
// when that is true of every invariant. Anything short of it is not judged.
//
// evidence.ts reads the files and fills this in; nothing here takes a default.

/** What the Engine Output and the Assessment Context show about one invariant at one tested value. */
export interface Evidence {
  /** The Engine Output, or a Breach it bears out, shows this invariant broke here. */
  broke: boolean;
  /**
   * Why no invariant can be called held here: a run is missing or stopped
   * early, something broke and which invariant is not recorded, or the record
   * is incomplete or contradicts itself. Null when it is whole.
   */
  blocked: string | null;
  /** Why this one was not judged in every run here; null when it was. */
  open: string | null;
  /** Whether the invariant was shown to fire on an injected violation; null when that is not in yet. */
  fired: boolean | null;
  /** The Gap the Assessment declares for it, or null. */
  gap: DeclaredGap | null;
}

/** An invariant the Assessment calls a Gap, with the reason it documents; null when it documents none. */
export interface DeclaredGap {
  reason: string | null;
}

export type Judgement =
  | { state: "broke" }
  | { state: "held" }
  /** `gap` is the documented reason when a declared Gap is all that leaves the result open. */
  | { state: "not-judged"; why: string; gap: string | null };

export function judge({ broke, blocked, open, fired, gap }: Evidence): Judgement {
  if (broke) return { state: "broke" };
  if (blocked !== null) return { state: "not-judged", why: blocked, gap: null };
  if (gap !== null) {
    return gap.reason === null
      ? { state: "not-judged", why: "a Gap this Assessment does not explain", gap: null }
      : { state: "not-judged", why: `a Gap: ${gap.reason}`, gap: gap.reason };
  }
  const why = fired === null ? "Firing Check not recorded here" : fired ? open : "no Firing Check fired";
  return why === null ? { state: "held" } : { state: "not-judged", why, gap: null };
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
 * was not judged. `same_gap` is a result both sides leave open for the one Gap
 * they both document. Held on both sides is no change, and null.
 */
export const CHANGE_KINDS = [
  "added",
  "broke_not_judged_before",
  "no_longer_judged",
  "never_judged",
  "same_gap",
  "fixed",
  "unchanged",
  "held_not_judged_before"
] as const;

export type ChangeKind = (typeof CHANGE_KINDS)[number];

export function judgeChange(previous: Judgement, current: Judgement): ChangeKind | null {
  if (previous.state === "not-judged" && current.state === "not-judged") {
    return previous.gap !== null && previous.gap === current.gap ? "same_gap" : "never_judged";
  }
  if (current.state === "not-judged") return "no_longer_judged";
  if (previous.state === "not-judged") return current.state === "broke" ? "broke_not_judged_before" : "held_not_judged_before";
  if (previous.state === current.state) return current.state === "broke" ? "unchanged" : null;
  return current.state === "broke" ? "added" : "fixed";
}

/**
 * The comparison as one answer. `added` and `broke-now` are Breaches the
 * previous Assessment does not show; `not-judged` means the current one leaves
 * a result open that could hide one. A Gap both sides document is not that.
 */
export type ComparisonVerdict = "added" | "broke-now" | "not-judged" | "clear";

export function judgeComparison(summary: Record<ChangeKind, number>): ComparisonVerdict {
  if (summary.added > 0) return "added";
  if (summary.broke_not_judged_before > 0) return "broke-now";
  return summary.no_longer_judged + summary.never_judged > 0 ? "not-judged" : "clear";
}
