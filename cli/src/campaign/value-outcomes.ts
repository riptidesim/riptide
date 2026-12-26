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
  /** Runs that stopped early; an invariant they did not break was not judged in them. */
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
  /** Every tested value, in the order the sweep declared them; one with an empty coordinate when nothing was swept. */
  values: ValueOutcome[];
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
 * than a list of values. With no axis, the whole run is one value.
 */
export function valueOutcomes(axes: RiskSurfaceAxis[], runs: ValueOutcomeRun[]): ValueOutcomes | undefined {
  if (axes.some((axis) => axis.binning.method !== "value")) return undefined;
  type Tally = { bins: number[]; value: ValueOutcome; broke: Map<string, { runs: number; seed: string }>; unjudged: Map<string, number> };
  const tallies = new Map<string, Tally>();

  for (const run of runs) {
    const bins = axes.map((axis) => axis.bins.findIndex((bin) => bin.value === run.coordinate[axis.name]));
    // The surface places no run off its grid, so neither does this.
    if (bins.includes(-1)) continue;
    const key = bins.join(",");
    let tally = tallies.get(key);
    if (tally === undefined) {
      const coordinate = Object.fromEntries(axes.map((axis) => [axis.name, run.coordinate[axis.name]!]));
      tally = { bins, value: { coordinate, runs: 0, unfinished_runs: 0, broke: [], unjudged: [] }, broke: new Map(), unjudged: new Map() };
      tallies.set(key, tally);
    }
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
    values: [...tallies.values()]
      .sort((a, b) => {
        const axis = a.bins.findIndex((bin, index) => bin !== b.bins[index]);
        return axis === -1 ? 0 : a.bins[axis]! - b.bins[axis]!;
      })
      .map(({ value, broke, unjudged }) => ({
        ...value,
        broke: byInvariant([...broke].map(([invariant, entry]) => ({ invariant, ...entry }))),
        unjudged: byInvariant([...unjudged].map(([invariant, count]) => ({ invariant, runs: count })))
      }))
  };
}

function byInvariant<T extends { invariant: string }>(entries: T[]): T[] {
  return entries.sort((a, b) => compareCodePoints(a.invariant, b.invariant));
}
