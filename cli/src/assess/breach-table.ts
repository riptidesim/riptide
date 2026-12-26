// The invariant-by-tested-value table behind the HTML report and the Breach
// comparison, and the comparison itself. A cell says "held" only when the
// invariant's Firing Check fired and every run at that value finished; anything
// weaker is named as what it is, never as a pass.

import { compareCodePoints } from "../compare.js";
import type { ValueOutcomes } from "../campaign/value-outcomes.js";
import type { AssessmentContext } from "./context.js";
import type { AssessmentModel } from "./model.js";

export interface TestedValue {
  /** `90`, or `drop=300, lag=2` when the sweep has several axes. */
  label: string;
  /** Null for a run with no sweep, and for a bin that is a range. */
  coordinate: Record<string, number> | null;
  runs: number;
  unfinished_runs: number;
  /** Whether any invariant broke here, named or not; null when the Engine Output does not say. */
  broke: boolean | null;
}

export type Cell =
  | { state: "broke"; runs: number | null; seed: string | null }
  | { state: "held" }
  /** No run could tell: no Firing Check, a run that stopped early, or a value it could not read. */
  | { state: "not-judged"; why: string }
  /** Something broke here, and the Assessment does not record which invariant. */
  | { state: "unknown" };

export interface BreachRow {
  invariant: string;
  provenance: "floor" | "agent" | null;
  /** One cell per tested value, in the same order. */
  cells: Cell[];
}

export interface BreachTable {
  axes: string[];
  values: TestedValue[];
  rows: BreachRow[];
}

const WHOLE_RUN = "whole run";
const NO_FIRING_CHECK = "no Firing Check fired";
const NO_CONTEXT = "Firing Check not recorded here";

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
  const values = testedValues(model, axes);
  const rows = [...names].map((invariant): BreachRow => {
    const entry = declared.get(invariant);
    const unchecked = context === null ? NO_CONTEXT : entry?.firing_check === "fired" ? null : NO_FIRING_CHECK;
    return {
      invariant,
      provenance: entry?.provenance ?? null,
      cells: values.map((value, index) => cellOf(model, context, invariant, value, index, unchecked))
    };
  });
  // First to break first, so the table reads as the order things go wrong.
  const firstBreak = (row: BreachRow) => {
    const at = row.cells.findIndex((cell) => cell.state === "broke");
    return at === -1 ? Number.MAX_SAFE_INTEGER : at;
  };
  rows.sort((a, b) => firstBreak(a) - firstBreak(b) || compareCodePoints(a.invariant, b.invariant));
  return { axes, values, rows };
}

/** Which invariant broke where, as the Engine recorded it; undefined on Engine Output from before it did. */
export function outcomesOf(model: AssessmentModel): ValueOutcomes | undefined {
  return model.value_outcomes ?? model.correctness?.guided_sim?.value_outcomes;
}

function testedValues(model: AssessmentModel, axes: string[]): TestedValue[] {
  const outcomes = outcomesOf(model);
  if (outcomes) {
    return outcomes.values.map((value) => ({
      label: labelOf(axes.map((axis) => [axis, String(value.coordinate[axis])])),
      coordinate: axes.length > 0 ? value.coordinate : null,
      runs: value.runs,
      unfinished_runs: value.unfinished_runs,
      broke: value.broke.length > 0
    }));
  }
  if (model.surface) {
    const { surface } = model;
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
        unfinished_runs: 0,
        broke: cell.invariant_failure_rate > 0
      };
    });
  }
  return [{ label: WHOLE_RUN, coordinate: null, runs: model.correctness?.guided_sim?.iterations ?? 0, unfinished_runs: 0, broke: null }];
}

function labelOf(parts: Array<[string, string]>): string {
  if (parts.length === 0) return WHOLE_RUN;
  return parts.length === 1 ? parts[0]![1] : parts.map(([axis, value]) => `${axis}=${value}`).join(", ");
}

function cellOf(
  model: AssessmentModel,
  context: AssessmentContext | null,
  invariant: string,
  value: TestedValue,
  index: number,
  unchecked: string | null
): Cell {
  const outcome = outcomesOf(model)?.values[index];
  if (outcome) {
    const broke = outcome.broke.find((entry) => entry.invariant === invariant);
    if (broke) return { state: "broke", runs: broke.runs, seed: broke.seed };
    if (unchecked) return { state: "not-judged", why: unchecked };
    if (outcome.unfinished_runs > 0) {
      return { state: "not-judged", why: `${outcome.unfinished_runs} of ${outcome.runs} runs stopped early` };
    }
    const unjudged = outcome.unjudged.find((entry) => entry.invariant === invariant);
    return unjudged
      ? { state: "not-judged", why: `could not be read in ${unjudged.runs} of ${outcome.runs} runs` }
      : { state: "held" };
  }

  const breach = context?.breaches.find(
    (entry) => entry.invariant_id === invariant && sameCoordinate(entry.coordinate ?? {}, value.coordinate ?? {})
  );
  if (breach) return { state: "broke", runs: null, seed: breach.seed };
  if (unchecked) return { state: "not-judged", why: unchecked };
  if (value.runs === 0) return { state: "not-judged", why: "no run finished here" };
  if (model.surface === null) return { state: "not-judged", why: "which invariants broke is not recorded here" };
  if (model.surface.cells[index]!.invariant_failure_rate > 0) return { state: "unknown" };
  const totals = model.totals;
  return totals && totals.completed_runs < totals.requested_runs
    ? { state: "not-judged", why: "some runs of the sweep stopped early" }
    : { state: "held" };
}

function sameCoordinate(a: Record<string, number>, b: Record<string, number>): boolean {
  const axes = Object.keys(a);
  return axes.length === Object.keys(b).length && axes.every((axis) => a[axis] === b[axis]);
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

export const BREACH_COMPARISON_SCHEMA_VERSION = "breach-comparison.v1" as const;

/**
 * `added`: breaks now and did not before. `fixed`: broke before, and held now
 * in a run that could have caught it. `unchanged`: breaks in both.
 * `not_judged`: one side cannot tell, so it is neither a fix nor a pass.
 */
export type BreachChangeKind = "added" | "fixed" | "unchanged" | "not_judged";

export interface BreachChange {
  /** The tested value; empty for a run with no sweep. */
  coordinate: Record<string, number>;
  value: string;
  invariant: string;
  change: BreachChangeKind;
  previous: string;
  current: string;
}

export interface BreachComparison {
  schema_version: typeof BREACH_COMPARISON_SCHEMA_VERSION;
  summary: Record<BreachChangeKind, number>;
  changes: BreachChange[];
}

/** Compare two tables over the same tested values. Pairs that held on both sides, or were never judged, are left out. */
export function compareBreaches(previous: BreachTable, current: BreachTable): BreachComparison {
  const before = new Map(previous.rows.map((row) => [row.invariant, row]));
  const after = new Map(current.rows.map((row) => [row.invariant, row]));
  const names = [...new Set([...before.keys(), ...after.keys()])].sort(compareCodePoints);
  const at = new Map(previous.values.map((value, index) => [value.label, index]));

  const absent: Cell = { state: "not-judged", why: "not in this Assessment" };
  const changes = current.values.flatMap((value, index) =>
    names.flatMap((invariant): BreachChange[] => {
      const was = before.get(invariant)?.cells[at.get(value.label) ?? -1] ?? absent;
      const now = after.get(invariant)?.cells[index] ?? absent;
      const change = changeOf(was, now);
      if (change === null) return [];
      return [
        {
          coordinate: value.coordinate ?? {},
          value: value.label,
          invariant,
          change,
          previous: describeCell(was, previous.values[at.get(value.label) ?? -1]?.runs ?? 0),
          current: describeCell(now, value.runs)
        }
      ];
    })
  );
  const summary = { added: 0, fixed: 0, unchanged: 0, not_judged: 0 };
  for (const entry of changes) summary[entry.change] += 1;
  return { schema_version: BREACH_COMPARISON_SCHEMA_VERSION, summary, changes };
}

function changeOf(was: Cell, now: Cell): BreachChangeKind | null {
  if (now.state === "broke") return was.state === "broke" ? "unchanged" : was.state === "unknown" ? "not_judged" : "added";
  if (was.state === "broke") return now.state === "held" ? "fixed" : "not_judged";
  if (was.state === "unknown" || now.state === "unknown") return "not_judged";
  // Evidence the previous Assessment had and this one lost.
  if (was.state === "held" && now.state === "not-judged") return "not_judged";
  return null;
}

export function describeCell(cell: Cell, runs: number): string {
  switch (cell.state) {
    case "broke":
      return cell.runs === null ? "broke" : `broke in ${cell.runs} of ${runs} runs`;
    case "held":
      return "held";
    case "not-judged":
      return `not judged: ${cell.why}`;
    case "unknown":
      return "an invariant broke here, but which one is not recorded";
  }
}
