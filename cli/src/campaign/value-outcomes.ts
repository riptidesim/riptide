// What each invariant showed at each tested value. A risk surface pools every
// invariant into one failure rate per cell; this keeps them apart, so an
// Assessment can say where each one starts to break. Every count is one part
// of a sum, so a record that lost or changed one no longer adds up.

import { z } from "zod";

import { compareCodePoints } from "../compare.js";
import type { RiskSurfaceAxis } from "./surface.js";

export const VALUE_OUTCOMES_SCHEMA_VERSION = "value-outcomes.v1" as const;

const count = z.number().int().nonnegative();

const InvariantResultSchema = z
  .object({
    invariant: z.string().min(1),
    /** Runs in which it broke, held and was not judged: together, every run at this value. */
    broke: count,
    held: count,
    not_judged: count,
    /** The first seed that broke it; null when none did. */
    seed: z.string().nullable()
  })
  .strict();

const ValueOutcomeSchema = z
  .object({
    coordinate: z.record(z.string(), z.number()),
    runs: count,
    /** Runs whose end-of-run check returned: it judged every invariant, one listed in no result included. */
    checked_runs: count,
    /** Runs that ran every flow and whose end-of-run check then stopped with an error, which can come before it judged them all. */
    check_error_runs: count,
    /** Runs that stopped before the end-of-run check. These three are every run at this value. */
    unfinished_runs: count,
    /** Runs that show any sign that some invariant broke. */
    broken_runs: count,
    /** Of those, the runs with a sign that no result here names, such as an error that says an invariant was violated. */
    unnamed_break_runs: count,
    /** One entry per name in `invariants`, in the same order. */
    results: z.array(InvariantResultSchema)
  })
  .strict();

/** The record's shape. Read one from a file through `assess/evidence.ts`, which also checks that it adds up. */
export const ValueOutcomesSchema = z
  .object({
    schema_version: z.literal(VALUE_OUTCOMES_SCHEMA_VERSION),
    /** The swept axes, in the surface's order. */
    axes: z.array(z.string()),
    /** Runs asked for; null when the run document does not say. */
    planned_runs: count.nullable(),
    /** Planned runs that no value accounts for: never started, or recorded without the value they ran at. */
    missing_runs: count.nullable(),
    /** Every invariant the run is known to check. */
    invariants: z.array(z.string().min(1)),
    /** Whether those are all of them: false when the runtime did not record the simulation's own, which then appear only where they broke. */
    invariants_complete: z.boolean(),
    /** Every value the sweep declares, in its order; one with an empty coordinate when nothing was swept. */
    values: z.array(ValueOutcomeSchema)
  })
  .strict();

export type ValueOutcomes = z.infer<typeof ValueOutcomesSchema>;
export type ValueOutcome = z.infer<typeof ValueOutcomeSchema>;

/** What one run says about each invariant. */
export interface ValueOutcomeRun {
  coordinate: Record<string, number>;
  seed: string;
  end: "checked" | "check-error" | "unfinished";
  broke: string[];
  held: string[];
  /** The run shows a break that `broke` does not name. */
  unnamedBreak: boolean;
}

export interface ValueOutcomesInput {
  axes: RiskSurfaceAxis[];
  runs: ValueOutcomeRun[];
  /** How many runs were asked for: a run outside a sweep stops at the first seed that fails. */
  planned: number | null;
  invariants: string[];
  /** Whether `invariants` is every one the run checks. */
  complete: boolean;
}

/** Group the runs by tested value, or undefined when an axis is a range rather than a list of values. */
export function valueOutcomes({ axes, runs, planned, invariants, complete }: ValueOutcomesInput): ValueOutcomes | undefined {
  if (axes.some((axis) => axis.binning.method !== "value")) return undefined;
  const names = [...new Set(invariants)].sort(compareCodePoints);
  // Every combination the sweep declares, so one that recorded no run is still listed.
  const grid = axes.reduce<number[][]>((at, axis) => at.flatMap((bins) => axis.bins.map((_, bin) => [...bins, bin])), [[]]);
  const placed = new Map<string, ValueOutcomeRun[]>(grid.map((bins) => [bins.join(","), []]));
  for (const run of runs) {
    const bins = axes.map((axis) => axis.bins.findIndex((bin) => bin.value === run.coordinate[axis.name]));
    // The surface places no run off its grid, so neither does this.
    placed.get(bins.join(","))?.push(run);
  }
  const found = [...placed.values()].reduce((sum, at) => sum + at.length, 0);
  const asked = planned === null ? null : Math.max(planned, runs.length);
  return {
    schema_version: VALUE_OUTCOMES_SCHEMA_VERSION,
    axes: axes.map((axis) => axis.name),
    planned_runs: asked,
    missing_runs: asked === null ? null : asked - found,
    invariants: names,
    invariants_complete: complete,
    values: grid.map((bins) => {
      const at = placed.get(bins.join(","))!;
      const ended = (end: ValueOutcomeRun["end"]) => at.filter((run) => run.end === end).length;
      return {
        coordinate: Object.fromEntries(axes.map((axis, index) => [axis.name, axis.bins[bins[index]!]!.value as number])),
        runs: at.length,
        checked_runs: ended("checked"),
        check_error_runs: ended("check-error"),
        unfinished_runs: ended("unfinished"),
        broken_runs: at.filter((run) => run.broke.length > 0 || run.unnamedBreak).length,
        unnamed_break_runs: at.filter((run) => run.unnamedBreak).length,
        results: names.map((invariant) => {
          const broke = at.filter((run) => run.broke.includes(invariant));
          const held = at.filter((run) => run.held.includes(invariant)).length;
          return { invariant, broke: broke.length, held, not_judged: at.length - broke.length - held, seed: broke[0]?.seed ?? null };
        })
      };
    })
  };
}
