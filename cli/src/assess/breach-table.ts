// The invariant-by-tested-value table behind the HTML report and the Breach
// comparison, and the comparison itself. It gathers what each output records
// for a cell; what that evidence amounts to is decided in verdict.ts alone.

import { compareCodePoints } from "../compare.js";
import type { ValueOutcomes } from "../campaign/value-outcomes.js";
import type { AssessmentContext } from "./context.js";
import type { AssessmentModel } from "./model.js";
import {
  CHANGE_KINDS,
  judge,
  judgeAll,
  judgeChange,
  judgeComparison,
  type ChangeKind,
  type ComparisonVerdict,
  type Evidence,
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

export type Cell =
  | { state: "broke"; runs: number | null; seed: string | null }
  | { state: "held" }
  | { state: "not-judged"; why: string };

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
}

const WHOLE_RUN = "whole run";

/** Build the table from Engine Output, and from the Assessment Context once it is written. */
export function breachTable(model: AssessmentModel, context: AssessmentContext | null): BreachTable {
  const outcomes = outcomesOf(model);
  const axes = outcomes?.axes ?? model.surface?.axes.map((axis) => axis.name) ?? [];
  const declared = new Map((context?.invariants ?? []).map((invariant) => [invariant.id, invariant]));
  const names = new Set([
    ...declared.keys(),
    ...(context?.breaches ?? []).map((breach) => breach.invariant_id),
    ...(model.scope.step_checks ?? []).map((check) => check.invariant),
    ...(outcomes?.values ?? []).flatMap((value) => value.broke.map((entry) => entry.invariant))
  ]);
  const tested = testedValues(model, axes);
  const rows = [...names].map((invariant): BreachRow => {
    const entry = declared.get(invariant);
    const fired = context === null ? null : entry?.firing_check === "fired";
    const cells = tested.map((value, index) => cellOf(model, context, invariant, value, index, fired));
    return { invariant, provenance: entry?.provenance ?? null, cells, verdict: judgeAll(cells) };
  });
  const values = tested.map((value, index): TestedValue => {
    const verdict = judgeAll(rows.map((row) => row.cells[index]!));
    return { ...value, verdict: value.broke ? "broke" : verdict };
  });
  // First to break first, so the table reads as the order things go wrong.
  const firstBreak = (row: BreachRow) => {
    const at = row.cells.findIndex((cell) => cell.state === "broke");
    return at === -1 ? Number.MAX_SAFE_INTEGER : at;
  };
  rows.sort((a, b) => firstBreak(a) - firstBreak(b) || compareCodePoints(a.invariant, b.invariant));
  return { axes, values, rows, verdict: judgeAll(values.map((value) => ({ state: value.verdict }))) };
}

/** Which invariant broke where, as the Engine recorded it; undefined on Engine Output from before it did. */
export function outcomesOf(model: AssessmentModel): ValueOutcomes | undefined {
  return model.value_outcomes ?? model.correctness?.guided_sim?.value_outcomes;
}

type Recorded = Omit<TestedValue, "verdict">;

function testedValues(model: AssessmentModel, axes: string[]): Recorded[] {
  const outcomes = outcomesOf(model);
  if (outcomes) {
    // A run with no sweep also counts its failed iterations on their own.
    const failed = axes.length === 0 ? failedIterations(model) : 0;
    return outcomes.values.map((value): Recorded => ({
      label: labelOf(axes.map((axis) => [axis, String(value.coordinate[axis])])),
      coordinate: axes.length > 0 ? value.coordinate : null,
      runs: value.runs,
      unfinished_runs: Math.max(value.unfinished_runs, failed),
      broke: value.broke.length > 0
    }));
  }
  const { surface, totals } = model;
  if (surface) {
    const allFinished = totals !== null && totals.completed_runs === totals.requested_runs;
    return surface.cells.map((cell) => {
      const bins = cell.coords.map((coord) => {
        const axis = surface.axes.find((entry) => entry.name === coord.axis)!;
        return [axis.name, axis.bins[coord.bin_index]!] as const;
      });
      const exact = bins.every(([, bin]) => typeof bin.value === "number");
      return {
        label: labelOf(bins.map(([axis, bin]) => [axis, bin.label])),
        coordinate: exact ? Object.fromEntries(bins.map(([axis, bin]) => [axis, bin.value as number])) : null,
        runs: cell.run_count,
        unfinished_runs: allFinished ? 0 : null,
        broke: cell.invariant_failure_rate > 0
      };
    });
  }
  const runs = model.correctness?.guided_sim?.iterations ?? 0;
  return [{ label: WHOLE_RUN, coordinate: null, runs, unfinished_runs: failedIterations(model), broke: null }];
}

function failedIterations(model: AssessmentModel): number {
  const run = model.correctness?.guided_sim;
  return run ? run.errors + run.panics : 0;
}

function labelOf(parts: Array<[string, string]>): string {
  if (parts.length === 0) return WHOLE_RUN;
  return parts.length === 1 ? parts[0]![1] : parts.map(([axis, value]) => `${axis}=${value}`).join(", ");
}

function cellOf(
  model: AssessmentModel,
  context: AssessmentContext | null,
  invariant: string,
  value: Recorded,
  index: number,
  fired: boolean | null
): Cell {
  const outcomes = outcomesOf(model);
  const outcome = outcomes?.values[index];
  const named = outcome?.broke.find((entry) => entry.invariant === invariant);
  // Without the Engine's own record, the Breach the Assessment explains names one.
  const breach = outcomes
    ? undefined
    : context?.breaches.find(
        (entry) => entry.invariant_id === invariant && sameCoordinate(entry.coordinate ?? {}, value.coordinate ?? {})
      );
  const broke: Evidence["broke"] =
    named || breach ? "yes" : value.broke === null ? "unrecorded" : outcome === undefined && value.broke ? "unnamed" : "no";
  const unread = outcomes
    ? outcome?.unjudged.find((entry) => entry.invariant === invariant)?.runs
    : model.scope.step_checks?.find((check) => check.invariant === invariant)?.unjudged_runs;
  const judged = judge({
    broke,
    fired,
    runs: value.runs,
    unfinished: value.unfinished_runs,
    unread: unread ?? 0,
    missing: outcomes?.missing_runs ?? 0
  });
  return judged.state === "broke" ? { state: "broke", runs: named?.runs ?? null, seed: named?.seed ?? breach?.seed ?? null } : judged;
}

function sameCoordinate(a: Record<string, number>, b: Record<string, number>): boolean {
  const axes = Object.keys(a);
  return axes.length === Object.keys(b).length && axes.every((axis) => a[axis] === b[axis]);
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

  const absent: Cell = { state: "not-judged", why: "not in this Assessment" };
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
