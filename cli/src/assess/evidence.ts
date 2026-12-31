// The one step between an Assessment's files and the rule in verdict.ts. It
// checks that the Engine Output's records are whole and agree with each other,
// and hands on either what they show or why they show nothing. Every reader of
// a result goes through here, so a missing or contradictory field can only
// ever leave a result open, never read as held.

import { z } from "zod";

import { ValueOutcomesSchema, type ValueOutcomes } from "../campaign/value-outcomes.js";
import { compareCodePoints } from "../compare.js";
import type { AssessmentContext } from "./context.js";
import type { AssessmentModel } from "./model.js";
import type { Evidence } from "./verdict.js";

/** What the Engine Output records for one invariant at one tested value. */
export interface RecordedResult {
  /** Runs in which it broke. */
  broke: number;
  /** Runs in which it was judged and held. */
  held: number;
  /** The first seed that broke it. */
  seed: string | null;
}

/** One tested value, as the Engine Output records it. */
export interface RecordedValue {
  /** `90`, or `drop=300, lag=2` when the sweep has several axes. */
  label: string;
  /** Null for a run with no sweep, and for a bin that is a range. */
  coordinate: Record<string, number> | null;
  runs: number;
  /** Runs that stopped early; null when some did and the Engine Output does not say where. */
  unfinished: number | null;
  /** Runs in which some invariant broke, named or not; null when the Engine Output does not settle it. */
  broken: number | null;
  /** Why nothing here can be called held, or null. */
  blocked: string | null;
  /** By invariant; empty when the Engine Output does not name them. */
  results: Map<string, RecordedResult>;
  /** Runs in which every invariant was judged, one the Engine does not know by name included. */
  checked: number;
}

/** Everything the Engine Output says about what broke and what held. */
export interface EngineEvidence {
  axes: string[];
  values: RecordedValue[];
  /** Whether it records which invariant broke at each value. */
  named: boolean;
  /** Every invariant it names. */
  invariants: string[];
  /** Whether those are all the run checks, so any other name is not one of its invariants. */
  complete: boolean;
  /** Planned runs that no value accounts for; null when that is not recorded. */
  missing: number | null;
  /** Runs in which some invariant broke, of the runs recorded: the most any of its records shows. */
  broken: { runs: number; of: number };
  /** Invariants a check after a flow step found broken, when no record places the break at a value. */
  unplaced: Map<string, { runs: number; of: number }>;
  /** What of the Engine Output could not be read at all, or null. */
  unreadable: "the sweep" | "the run" | null;
}

const WHOLE_RUN = "whole run";
const NOT_WHOLE = "the Engine Output's record of this result is incomplete or contradicts itself";
const UNNAMED = "an invariant broke here, and the Engine Output does not say which";

const NO_SUCH_INVARIANT = "this run has no invariant with that name";
const NO_VALUE_RECORD =
  "the Engine Output does not record which invariant broke at each value: run `riptide sim surface` again with this Engine, then assess";

const count = z.number().int().nonnegative();

// A sweep of one value has no axis: its one cell holds every run.
const SurfaceSchema = z.object({
  axes: z
    .array(
      z.object({
        name: z.string(),
        binning: z.object({ method: z.string() }),
        // A bin that covers a range has no value.
        bins: z.array(z.object({ index: count, label: z.string(), value: z.unknown().optional() })).min(1)
      })
    ),
  cells: z.array(
    z.object({
      coords: z.array(z.object({ axis: z.string(), bin_index: count })),
      run_count: count,
      invariant_failure_rate: z.number().min(0).max(1)
    })
  )
});
type Surface = z.infer<typeof SurfaceSchema>;

const TotalsSchema = z.object({
  requested_runs: count,
  completed_runs: count,
  passed_runs: count,
  invariant_failed_runs: count
});

/** The count of broken runs on its own, so it is read when nothing beside it can be. */
const BrokenTotalSchema = z.object({ invariant_failed_runs: count });

const SingleRunSchema = z.object({ iterations: count, tx_success: count, errors: count, panics: count });

const StepChecksSchema = z.array(z.object({ invariant: z.string(), runs: count, breached_runs: count, unjudged_runs: count }));

/** The parts of the Engine Output that record results; the verdict is decided from them before the rest is written. */
export type RecordedModel = Pick<AssessmentModel, "surface" | "totals" | "scope" | "correctness" | "value_outcomes" | "tested">;

/** Read what the Engine Output records, checked against itself. */
export function engineEvidence(model: RecordedModel): EngineEvidence {
  const evidence = model.surface === null ? singleRun(model) : sweep(model);
  // An Engine that names what it exercised and names nothing ran no test of the program.
  const nothingRan = model.scope.instructions_exercised?.length === 0 ? "no instruction of the program succeeded in any run" : null;
  return nothingRan === null ? evidence : blockAll(evidence, nothingRan);
}

/** "An invariant broke in 1 of 2 run(s): `no_bad_debt`", or null when no run counts a break. */
export function describeBreaks(engine: EngineEvidence): string | null {
  const { runs, of } = engine.broken;
  if (runs === 0) return null;
  const recorded = engine.values.flatMap((value) => [...value.results].filter(([, result]) => result.broke > 0).map(([name]) => name));
  const names = [...new Set([...recorded, ...engine.unplaced.keys()])].sort(compareCodePoints);
  return `An invariant broke in ${runs} of ${of} run(s)${names.length > 0 ? `: ${names.map((name) => `\`${name}\``).join(", ")}` : ""}`;
}

/** One invariant at one tested value, ready to be judged. */
export function evidenceFor(
  engine: EngineEvidence,
  context: AssessmentContext | null,
  invariant: string,
  index: number
): Evidence & { runs: number | null; seed: string | null } {
  const value = engine.values[index]!;
  const recorded = value.results.get(invariant);
  // Only where the Engine Output names no invariant can the Breach the
  // Assessment explains name one, and only where something did break.
  const breach =
    engine.named || value.broken === 0
      ? undefined
      : context?.breaches.find(
          (entry) => entry.invariant_id === invariant && sameCoordinate(entry.coordinate ?? {}, value.coordinate ?? {})
        );
  const named = recorded !== undefined && recorded.broke > 0;
  const stepped = !engine.named && engine.axes.length === 0 && engine.unplaced.has(invariant);
  const held = recorded?.held ?? value.checked;
  const entry = context?.invariants.find((candidate) => candidate.id === invariant);
  const documented = context?.gaps.find((gap) => gap.subject === invariant);
  return {
    broke: named || breach !== undefined || stepped,
    // A documented Gap may be for an invariant nobody could write, which no run has.
    blocked: engine.complete && !engine.invariants.includes(invariant) && documented === undefined ? NO_SUCH_INVARIANT : value.blocked,
    open: held === value.runs ? null : `could not be judged in ${value.runs - held} of ${value.runs} runs`,
    fired: context === null ? null : entry?.firing_check === "fired",
    gap: documented !== undefined || entry?.outcome === "gap" ? { reason: documented?.reason ?? null } : null,
    runs: named ? recorded.broke : null,
    seed: named ? recorded.seed : (breach?.seed ?? null)
  };
}

// ---------------------------------------------------------------------------
// A sweep
// ---------------------------------------------------------------------------

function sweep(model: RecordedModel): EngineEvidence {
  const parsed = SurfaceSchema.safeParse(model.surface);
  const grid = parsed.success ? gridOf(parsed.data) : null;
  if (!parsed.success || grid === null) {
    return unreadable("the sweep", "the sweep", model);
  }
  const surface = parsed.data;
  const axes = surface.axes.map((axis) => axis.name);
  const totals = TotalsSchema.safeParse(model.totals);
  const steps = StepChecksSchema.safeParse(model.scope.step_checks ?? []);
  const placed = sum(surface.cells.map((cell) => cell.run_count));
  const failed = sum(surface.cells.map(failedRuns));
  const shown = brokenTotal(model);
  const cells = grid.map((bins, index) => ({ bins, cell: surface.cells[index]!, ...placeOf(surface, bins) }));
  const base = {
    axes,
    broken: { runs: Math.max(failed, shown), of: totals.success ? totals.data.completed_runs : placed },
    unplaced: unplacedBreaks(steps),
    unreadable: null
  };
  const stepped = steps.success ? steps.data : [];
  const mostStepped = Math.max(0, ...stepped.map((check) => check.breached_runs));

  // The totals, the surface and the step checks count the same runs.
  const agrees =
    totals.success &&
    steps.success &&
    totals.data.passed_runs + totals.data.invariant_failed_runs === totals.data.completed_runs &&
    totals.data.completed_runs <= totals.data.requested_runs &&
    placed <= totals.data.completed_runs &&
    failed <= shown &&
    (placed < totals.data.completed_runs || failed === shown) &&
    steps.data.every((check) => check.breached_runs <= shown);

  const listed = surface.axes.every((axis) => axis.binning.method === "value");
  const record = ValueOutcomesSchema.safeParse(model.value_outcomes);
  // An Engine that records what it tested also records the result at each listed value.
  if (model.value_outcomes !== undefined || (listed && model.tested !== undefined)) {
    if (!record.success || !fits(record.data, axes, cells.map((entry) => entry.coordinate))) {
      return {
        ...base,
        named: false,
        invariants: [],
        complete: false,
        missing: null,
        values: cells.map(({ label, coordinate, cell }) => ({
          ...quiet(label, coordinate, cell.run_count),
          unfinished: null,
          broken: failedRuns(cell) > 0 ? failedRuns(cell) : null,
          blocked: failedRuns(cell) > 0 ? UNNAMED : model.value_outcomes === undefined ? NO_VALUE_RECORD : NOT_WHOLE
        }))
      };
    }
    const recorded = record.data;
    const runs = sum(recorded.values.map((value) => value.runs));
    const whole =
      agrees &&
      runs <= totals.data.requested_runs &&
      (recorded.missing_runs !== 0 || runs === totals.data.requested_runs);
    const placedBreaks = sum(recorded.values.map((value) => value.broken_runs));
    const stray = strayBreaks(
      Math.max(shown, failed, mostStepped) - placedBreaks,
      ...stepped.map((check) => check.breached_runs - brokeIn(recorded, check.invariant))
    );
    return {
      ...base,
      broken: { runs: Math.max(shown, failed, placedBreaks + stray), of: Math.max(base.broken.of, runs) },
      named: true,
      invariants: recorded.invariants,
      complete: recorded.invariants_complete,
      missing: recorded.missing_runs,
      values: cells.map(({ label, coordinate, cell }, index) => {
        const value = recorded.values[index]!;
        // The surface leaves out a run that stopped without breaking anything.
        const same =
          failedRuns(cell) === value.broken_runs &&
          cell.run_count <= value.runs &&
          value.runs - cell.run_count <= value.unfinished_runs + value.check_error_runs;
        return recordedValue(label, coordinate, recorded, value, failedRuns(cell), whole && same, stray);
      })
    };
  }

  // Before Engines recorded it, only the surface and the totals say anything.
  const allFinished = totals.success && totals.data.completed_runs === totals.data.requested_runs;
  // A completed run that no cell holds may be the one that broke something.
  const stray = strayBreaks(Math.max(shown, mostStepped) - failed);
  const offGrid = totals.success ? totals.data.completed_runs - placed : 0;
  const fullest = Math.max(...surface.cells.map((cell) => cell.run_count));
  const unread = steps.success ? steps.data.filter((check) => check.unjudged_runs > 0) : [];
  return {
    ...base,
    broken: { runs: failed + stray, of: base.broken.of },
    named: false,
    invariants: steps.success ? steps.data.map((check) => check.invariant) : [],
    complete: false,
    missing: null,
    values: cells.map(({ label, coordinate, cell }): RecordedValue => {
      const broken = failedRuns(cell);
      const runs = cell.run_count;
      return {
        ...quiet(label, coordinate, runs),
        unfinished: allFinished ? 0 : null,
        broken: broken > 0 || (agrees && offGrid === 0) ? broken : null,
        blocked:
          broken > 0
            ? UNNAMED
            : stray > 0
              ? strayReason(stray)
              : !agrees
                ? NOT_WHOLE
                : offGrid > 0
                  ? `${offGrid} of ${totals.data.completed_runs} runs are recorded at no tested value`
                  : runs === 0
                    ? "no run is recorded here"
                    : !allFinished
                      ? "some runs of the sweep did not finish"
                      : runs < fullest
                        ? `only ${runs} runs are recorded here, and ${fullest} at other values`
                        : null,
        // Where in the sweep it could not be read is not recorded, so it was judged for certain in none of these.
        results: new Map(unread.map((check) => [check.invariant, { broke: 0, held: Math.max(runs - check.unjudged_runs, 0), seed: null }]))
      };
    })
  };
}

/** Every combination of bins in the surface's order, or null when its cells are not exactly those. */
function gridOf(surface: Surface): number[][] | null {
  const grid = surface.axes.reduce<number[][]>((at, axis) => at.flatMap((bins) => axis.bins.map((_, bin) => [...bins, bin])), [[]]);
  const whole =
    surface.cells.length === grid.length &&
    surface.axes.every((axis) => axis.bins.every((bin, index) => bin.index === index)) &&
    surface.cells.every(
      (cell, index) =>
        cell.coords.length === surface.axes.length &&
        cell.coords.every((coord, at) => coord.axis === surface.axes[at]!.name && coord.bin_index === grid[index]![at])
    );
  return whole ? grid : null;
}

function placeOf(surface: Surface, bins: number[]): Pick<RecordedValue, "label" | "coordinate"> {
  if (surface.axes.length === 0) return { label: WHOLE_RUN, coordinate: null };
  const at = surface.axes.map((axis, index) => ({ axis: axis.name, bin: axis.bins[bins[index]!]! }));
  const exact = at.every(({ bin }) => typeof bin.value === "number");
  return {
    label: at.length === 1 ? at[0]!.bin.label : at.map(({ axis, bin }) => `${axis}=${bin.label}`).join(", "),
    coordinate: exact ? Object.fromEntries(at.map(({ axis, bin }) => [axis, bin.value as number])) : null
  };
}

function failedRuns(cell: Surface["cells"][number]): number {
  return Math.round(cell.invariant_failure_rate * cell.run_count);
}

// ---------------------------------------------------------------------------
// A run without a sweep
// ---------------------------------------------------------------------------

function singleRun(model: RecordedModel): EngineEvidence {
  const run = SingleRunSchema.safeParse(model.correctness?.guided_sim);
  const steps = StepChecksSchema.safeParse(model.scope.step_checks ?? []);
  if (!run.success || !steps.success) {
    const nothing = unreadable("the run", WHOLE_RUN, model);
    // The Engine writes null for a workspace with no guided-sim run: nothing is damaged.
    if (model.correctness?.guided_sim !== null || !steps.success || nothing.broken.runs > 0) return nothing;
    return { ...nothing, unreadable: null, values: nothing.values.map((value) => ({ ...value, blocked: "no guided-sim run was assessed" })) };
  }
  const { iterations, tx_success, errors, panics } = run.data;
  const stopped = errors + panics;
  const recorded = model.correctness?.guided_sim?.value_outcomes;
  const record = ValueOutcomesSchema.safeParse(recorded);
  const idle = iterations > 0 && tx_success === 0 ? "no transaction succeeded, so nothing was tested" : null;

  if (recorded !== undefined && record.success && fits(record.data, [], [null])) {
    const value = record.data.values[0]!;
    const whole = value.runs === iterations && value.unfinished_runs + value.check_error_runs === stopped;
    const stray = strayBreaks(...steps.data.map((check) => check.breached_runs - brokeIn(record.data, check.invariant)));
    const read = recordedValue(WHOLE_RUN, null, record.data, value, value.broken_runs, whole, stray);
    return {
      axes: [],
      named: true,
      invariants: record.data.invariants,
      complete: record.data.invariants_complete,
      missing: record.data.missing_runs,
      broken: { runs: value.broken_runs + stray, of: value.runs },
      unplaced: new Map(),
      unreadable: null,
      values: [{ ...read, blocked: read.blocked ?? idle }]
    };
  }
  const unplaced = unplacedBreaks(steps);
  return {
    axes: [],
    named: false,
    invariants: steps.data.map((check) => check.invariant),
    complete: false,
    missing: null,
    broken: { runs: Math.max(0, ...[...unplaced.values()].map((entry) => entry.runs)), of: iterations },
    unplaced,
    unreadable: null,
    values: [
      {
        ...quiet(WHOLE_RUN, null, iterations),
        unfinished: stopped,
        broken: unplaced.size > 0 ? Math.max(...[...unplaced.values()].map((entry) => entry.runs)) : null,
        blocked: recorded === undefined ? "which invariants broke is not recorded here" : NOT_WHOLE
      }
    ]
  };
}

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

/** Whether the record covers exactly these values, names each invariant once, and every count is part of its sum. */
function fits(record: ValueOutcomes, axes: string[], coordinates: Array<Record<string, number> | null>): boolean {
  const { invariants, values, planned_runs, missing_runs } = record;
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((entry, index) => entry === b[index]);
  return (
    same(record.axes, axes) &&
    values.length === coordinates.length &&
    values.every((value, index) => sameCoordinate(value.coordinate, coordinates[index] ?? {})) &&
    new Set(invariants).size === invariants.length &&
    (planned_runs === null) === (missing_runs === null) &&
    (planned_runs === null || planned_runs === missing_runs! + sum(values.map((value) => value.runs))) &&
    values.every((value) => same(value.results.map((result) => result.invariant), invariants))
  );
}

/**
 * Broken runs that no tested value accounts for, from how far each part of the
 * file that counts breaks goes beyond the values. They could have run at any
 * value, so any one of them leaves every invariant at every value not judged.
 */
function strayBreaks(...beyond: number[]): number {
  return Math.max(0, ...beyond);
}

function strayReason(runs: number): string {
  return `an invariant broke in ${runs} ${runs === 1 ? "run" : "runs"} that no tested value accounts for`;
}

/** Whether every count at one value is part of its sum. */
function addsUp(value: ValueOutcomes["values"][number]): boolean {
  const { runs, checked_runs, check_error_runs, unfinished_runs, broken_runs, unnamed_break_runs, results } = value;
  return (
    checked_runs + check_error_runs + unfinished_runs === runs &&
    broken_runs <= runs &&
    unnamed_break_runs <= broken_runs &&
    broken_runs <= sum(results.map((result) => result.broke)) + unnamed_break_runs &&
    results.every(
      (result) =>
        result.broke + result.held + result.not_judged === runs &&
        result.broke <= broken_runs &&
        (result.seed === null) === (result.broke === 0)
    )
  );
}

function recordedValue(
  label: string,
  coordinate: Record<string, number> | null,
  record: ValueOutcomes,
  value: ValueOutcomes["values"][number],
  shown: number,
  agrees: boolean,
  stray: number
): RecordedValue {
  const { runs, unfinished_runs } = value;
  const missing = record.missing_runs;
  const broken = Math.max(value.broken_runs, shown);
  const whole = agrees && addsUp(value);
  const named = whole && value.unnamed_break_runs === 0 && value.results.some((result) => result.broke > 0);
  return {
    label,
    coordinate,
    runs,
    unfinished: unfinished_runs,
    broken: whole || broken > 0 ? broken : null,
    blocked:
      broken > 0 && !named
        ? UNNAMED
        : stray > 0
          ? strayReason(stray)
          : !whole
            ? NOT_WHOLE
            : runs === 0
              ? "no run is recorded here"
              : unfinished_runs > 0
                ? `${unfinished_runs} of ${runs} runs did not finish`
                : missing === null
                  ? "how many runs were planned is not recorded"
                  : missing > 0
                    ? `${missing} planned ${missing === 1 ? "run is" : "runs are"} missing`
                    : null,
    // Counts that do not add up show neither a hold nor which invariant broke.
    results: new Map(
      whole ? value.results.map((result) => [result.invariant, { broke: result.broke, held: result.held, seed: result.seed }]) : []
    ),
    checked: value.checked_runs
  };
}

/** A value with nothing recorded against it yet. */
function quiet(label: string, coordinate: Record<string, number> | null, runs: number): RecordedValue {
  return { label, coordinate, runs, unfinished: 0, broken: 0, blocked: null, results: new Map(), checked: runs };
}

/** A record that cannot be read places no break, but the counts beside it still say whether there was one. */
function unreadable(what: "the sweep" | "the run", label: string, model: RecordedModel): EngineEvidence {
  const totals = TotalsSchema.safeParse(model.totals);
  const steps = StepChecksSchema.safeParse(model.scope.step_checks ?? []);
  const unplaced = unplacedBreaks(steps);
  const runs = Math.max(brokenTotal(model), ...[...unplaced.values()].map((entry) => entry.runs));
  const of = Math.max(runs, totals.success ? totals.data.completed_runs : 0, ...[...unplaced.values()].map((entry) => entry.of));
  return {
    axes: [],
    named: false,
    invariants: [],
    complete: false,
    missing: null,
    broken: { runs, of },
    unplaced,
    unreadable: what,
    values: [
      {
        ...quiet(label, null, of),
        unfinished: null,
        broken: runs > 0 ? runs : null,
        blocked: runs > 0 ? UNNAMED : `the Engine Output's record of ${what} could not be read`
      }
    ]
  };
}

/** Runs the totals count as broken; 0 when they do not say. */
function brokenTotal(model: RecordedModel): number {
  const total = BrokenTotalSchema.safeParse(model.totals);
  return total.success ? total.data.invariant_failed_runs : 0;
}

function blockAll(evidence: EngineEvidence, why: string): EngineEvidence {
  return { ...evidence, values: evidence.values.map((value) => ({ ...value, blocked: value.blocked ?? why })) };
}

function unplacedBreaks(steps: z.ZodSafeParseResult<z.infer<typeof StepChecksSchema>>): EngineEvidence["unplaced"] {
  return new Map(
    (steps.success ? steps.data : [])
      .filter((check) => check.breached_runs > 0)
      .map((check) => [check.invariant, { runs: check.breached_runs, of: check.runs }])
  );
}

function brokeIn(record: ValueOutcomes, invariant: string): number {
  return sum(record.values.flatMap((value) => value.results.filter((result) => result.invariant === invariant).map((result) => result.broke)));
}

export function sameCoordinate(a: Record<string, number>, b: Record<string, number>): boolean {
  const axes = Object.keys(a);
  return axes.length === Object.keys(b).length && axes.every((axis) => a[axis] === b[axis]);
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}
