// The invariant-by-tested-value table behind the HTML report and the Breach
// comparison, and the comparison itself. What each output records for a cell
// comes from evidence.ts; what that amounts to is decided in verdict.ts alone.

import { compareCodePoints } from "../compare.js";
import type { AssessmentContext } from "./context.js";
import { engineEvidence, evidenceFor, type EngineEvidence } from "./evidence.js";
import type { AssessmentModel } from "./model.js";
import {
  CHANGE_KINDS,
  judge,
  judgeAll,
  judgeChange,
  judgeComparison,
  type ChangeKind,
  type ComparisonVerdict,
  type Judgement,
  type Verdict
} from "./verdict.js";

export interface TestedValue {
  /** `90`, or `drop=300, lag=2` when the sweep has several axes. */
  label: string;
  /** Null for a run with no sweep, and for a bin that is a range. */
  coordinate: Record<string, number> | null;
  runs: number;
  /** Null when some run did not finish and the Engine Output does not say where. */
  unfinished_runs: number | null;
  /** Whether any invariant broke here, named or not; null when the Engine Output does not say. */
  broke: boolean | null;
  /** Every invariant's result here as one: held only when each of them held. */
  verdict: Verdict;
}

/** A result; a break with how many runs and the first seed, where the Engine Output records them. */
export type Cell = Exclude<Judgement, { state: "broke" }> | { state: "broke"; runs: number | null; seed: string | null };

export interface BreachRow {
  invariant: string;
  provenance: "floor" | "agent" | null;
  /** One cell per tested value, in the same order. */
  cells: Cell[];
  /** This invariant's results over every tested value as one. */
  verdict: Verdict;
}

export interface BreachTable {
  axes: string[];
  values: TestedValue[];
  rows: BreachRow[];
  /** The whole Assessment: held only when every invariant held at every tested value. */
  verdict: Verdict;
  /** Whether the Engine Output records which invariant broke at each value. */
  named: boolean;
  /** Planned runs that no value accounts for; null when that is not recorded. */
  missing_runs: number | null;
  /** Runs in which some invariant broke, of the runs recorded. */
  broken: EngineEvidence["broken"];
  /** What of the Engine Output could not be read at all, or null. */
  unreadable: EngineEvidence["unreadable"];
}

/** Build the table from Engine Output, and from the Assessment Context once it is written. */
export function breachTable(model: AssessmentModel, context: AssessmentContext | null): BreachTable {
  const engine = engineEvidence(model);
  const declared = new Map((context?.invariants ?? []).map((invariant) => [invariant.id, invariant]));
  const names = new Set([
    ...declared.keys(),
    ...(context?.breaches ?? []).map((breach) => breach.invariant_id),
    ...engine.invariants
  ]);
  const rows = [...names].map((invariant): BreachRow => {
    const cells = engine.values.map((_, index): Cell => {
      const evidence = evidenceFor(engine, context, invariant, index);
      const judged = judge(evidence);
      return judged.state === "broke" ? { state: "broke", runs: evidence.runs, seed: evidence.seed } : judged;
    });
    return { invariant, provenance: declared.get(invariant)?.provenance ?? null, cells, verdict: judgeAll(cells) };
  });
  const values = engine.values.map((value, index): TestedValue => {
    const broke = value.broken === null ? null : value.broken > 0;
    const verdict = judgeAll(rows.map((row) => row.cells[index]!));
    return {
      label: value.label,
      coordinate: value.coordinate,
      runs: value.runs,
      unfinished_runs: value.unfinished,
      broke,
      verdict: broke ? "broke" : verdict
    };
  });
  // First to break first, so the table reads as the order things go wrong.
  const firstBreak = (row: BreachRow) => {
    const at = row.cells.findIndex((cell) => cell.state === "broke");
    return at === -1 ? Number.MAX_SAFE_INTEGER : at;
  };
  rows.sort((a, b) => firstBreak(a) - firstBreak(b) || compareCodePoints(a.invariant, b.invariant));
  return {
    axes: engine.axes,
    values,
    rows,
    verdict: judgeAll(values.map((value) => ({ state: value.verdict }))),
    named: engine.named,
    missing_runs: engine.missing,
    broken: engine.broken,
    unreadable: engine.unreadable
  };
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

export const BREACH_COMPARISON_SCHEMA_VERSION = "breach-comparison.v1" as const;

export interface BreachChange {
  /** The tested value; empty for a run with no sweep. */
  coordinate: Record<string, number>;
  value: string;
  invariant: string;
  change: ChangeKind;
  previous: string;
  current: string;
}

export interface BreachComparison {
  schema_version: typeof BREACH_COMPARISON_SCHEMA_VERSION;
  /** The answer the page's headline and the exit status both give. */
  verdict: ComparisonVerdict;
  summary: Record<ChangeKind, number>;
  changes: BreachChange[];
}

/** Compare two tables over the same tested values. Only a pair that held on both sides is left out. */
export function compareBreaches(previous: BreachTable, current: BreachTable): BreachComparison {
  const before = new Map(previous.rows.map((row) => [row.invariant, row]));
  const after = new Map(current.rows.map((row) => [row.invariant, row]));
  const names = [...new Set([...before.keys(), ...after.keys()])].sort(compareCodePoints);
  const values = new Map([...current.values, ...previous.values].map((value) => [value.label, value]));

  const absent: Cell = { state: "not-judged", why: "not in this Assessment", gap: null };
  const side = (table: BreachTable, rows: Map<string, BreachRow>, label: string, invariant: string) => {
    const index = table.values.findIndex((value) => value.label === label);
    return { cell: rows.get(invariant)?.cells[index] ?? absent, runs: table.values[index]?.runs ?? 0 };
  };
  const changes = [...values.values()].flatMap((value) =>
    names.flatMap((invariant): BreachChange[] => {
      const was = side(previous, before, value.label, invariant);
      const now = side(current, after, value.label, invariant);
      const change = judgeChange(was.cell, now.cell);
      if (change === null) return [];
      return [
        {
          coordinate: value.coordinate ?? {},
          value: value.label,
          invariant,
          change,
          previous: describeCell(was.cell, was.runs),
          current: describeCell(now.cell, now.runs)
        }
      ];
    })
  );
  const summary = Object.fromEntries(CHANGE_KINDS.map((kind) => [kind, 0])) as Record<ChangeKind, number>;
  for (const entry of changes) summary[entry.change] += 1;
  // No invariant on either side leaves nothing to compare, which is not a clear result.
  const verdict = names.length === 0 ? "not-judged" : judgeComparison(summary);
  return { schema_version: BREACH_COMPARISON_SCHEMA_VERSION, verdict, summary, changes };
}

function describeCell(cell: Cell, runs: number): string {
  if (cell.state === "broke") return cell.runs === null ? "broke" : `broke in ${cell.runs} of ${runs} runs`;
  return cell.state === "held" ? "held" : `not judged: ${cell.why}`;
}
