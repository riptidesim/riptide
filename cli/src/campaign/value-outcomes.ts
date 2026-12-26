// Which invariant broke at which tested value. A risk surface pools every
// invariant into one failure rate per cell; this keeps them apart, so an
// Assessment can say where each one starts to break.

import { compareCodePoints } from "../compare.js";
import type { RiskSurfaceAxis } from "./surface.js";

export const VALUE_OUTCOMES_SCHEMA_VERSION = "value-outcomes.v1" as const;

/** One tested value: every run at one coordinate of the sweep. */
export interface ValueOutcome {
  coordinate: Record<string, number>;
  runs: number;
  /** Runs that did not finish; an invariant they did not break was not judged in them. */
  unfinished_runs: number;
  /** Invariants that broke here, with the first seed that broke each. */
  broke: Array<{ invariant: string; runs: number; seed: string }>;
  /** Invariants checked after every step that could never be judged in some of these runs. */
  unjudged: Array<{ invariant: string; runs: number }>;
}

export interface ValueOutcomes {
  schema_version: typeof VALUE_OUTCOMES_SCHEMA_VERSION;
  /** The swept axes, in the surface's order. */
  axes: string[];
  /** Every value the sweep declares, in its order; one with an empty coordinate when nothing was swept. */
  values: ValueOutcome[];
  /** Planned runs that no value accounts for: never started, or recorded without the value they ran at. */
  missing_runs: number;
}

/** What one run says about each invariant. */
export interface ValueOutcomeRun {
  coordinate: Record<string, number>;
  seed: string;
  finished: boolean;
  broke: string[];
  unjudged: string[];
}

/**
 * Group `runs` by tested value, or undefined when an axis is a range rather
 * than a list of values. With no axis, the whole run is one value. `planned`
 * is how many runs were asked for: a run outside a sweep stops at the first
 * seed that fails.
 */
export function valueOutcomes(axes: RiskSurfaceAxis[], runs: ValueOutcomeRun[], planned = runs.length): ValueOutcomes | undefined {
  if (axes.some((axis) => axis.binning.method !== "value")) return undefined;
  type Tally = { value: ValueOutcome; broke: Map<string, { runs: number; seed: string }>; unjudged: Map<string, number> };
  // Every combination the sweep declares, so one that recorded no run is still listed.
  const tallies = new Map<string, Tally>();
  for (const bins of axes.reduce<number[][]>((grid, axis) => grid.flatMap((at) => axis.bins.map((_, bin) => [...at, bin])), [[]])) {
    const coordinate = Object.fromEntries(axes.map((axis, index) => [axis.name, axis.bins[bins[index]!]!.value as number]));
    tallies.set(bins.join(","), {
      value: { coordinate, runs: 0, unfinished_runs: 0, broke: [], unjudged: [] },
      broke: new Map(),
      unjudged: new Map()
    });
  }

  let placed = 0;
  for (const run of runs) {
    const bins = axes.map((axis) => axis.bins.findIndex((bin) => bin.value === run.coordinate[axis.name]));
    const tally = tallies.get(bins.join(","));
    // The surface places no run off its grid, so neither does this.
    if (tally === undefined) continue;
    placed += 1;
    tally.value.runs += 1;
    if (!run.finished) tally.value.unfinished_runs += 1;
    for (const invariant of new Set(run.broke)) {
      const seen = tally.broke.get(invariant) ?? { runs: 0, seed: run.seed };
      tally.broke.set(invariant, { ...seen, runs: seen.runs + 1 });
    }
    for (const invariant of new Set(run.unjudged)) {
      tally.unjudged.set(invariant, (tally.unjudged.get(invariant) ?? 0) + 1);
    }
  }

  return {
    schema_version: VALUE_OUTCOMES_SCHEMA_VERSION,
    axes: axes.map((axis) => axis.name),
    missing_runs: Math.max(planned, runs.length) - placed,
    values: [...tallies.values()].map(({ value, broke, unjudged }) => ({
      ...value,
      broke: byInvariant([...broke].map(([invariant, entry]) => ({ invariant, ...entry }))),
      unjudged: byInvariant([...unjudged].map(([invariant, count]) => ({ invariant, runs: count })))
    }))
  };
}

function byInvariant<T extends { invariant: string }>(entries: T[]): T[] {
  return entries.sort((a, b) => compareCodePoints(a.invariant, b.invariant));
}
