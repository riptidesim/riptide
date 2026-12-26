// Which invariant broke at which tested value. The risk surface pools every
// invariant into one failure rate per cell; the run document behind it names
// the invariants each iteration broke, so `riptide assess` reads them back
// from the exact run the surface was built from.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import type { CampaignSummaryJson } from "../campaign/aggregation.js";
import type { RiskSurfaceDocument } from "../campaign/surface.js";
import { compareCodePoints } from "../compare.js";
import { mapIterationsToRuns } from "../sim/cartography.js";
import { sha256Hex } from "../state-pack/json.js";

export const VALUE_OUTCOMES_SCHEMA_VERSION = "value-outcomes.v1" as const;

type RunDocument = Parameters<typeof mapIterationsToRuns>[0];

/** One tested value: every iteration that ran at one coordinate of the sweep. */
export interface AssessmentValueOutcome {
  coordinate: Record<string, number>;
  runs: number;
  /** Iterations that stopped early; an invariant they did not break was not judged in them. */
  unfinished_runs: number;
  /** Invariants that broke here, with the first seed that broke each. */
  broke: Array<{ invariant: string; runs: number; seed: string }>;
  /** Invariants checked after every step that could never be judged in some of these runs. */
  unjudged: Array<{ invariant: string; runs: number }>;
}

export interface AssessmentValueOutcomes {
  schema_version: typeof VALUE_OUTCOMES_SCHEMA_VERSION;
  /** The swept axes, in the surface's order. */
  axes: string[];
  /** Every tested value, in the order the sweep declared them. */
  values: AssessmentValueOutcome[];
}

/**
 * The outcomes of the run `summary` was built from, or null when that run is
 * not under `root` any more (a checkout without `sim/artifacts/`), the root
 * did not come from a guided sim, or its axes are not lists of values. The run
 * is matched by the sha256 the summary recorded, never by name.
 */
export async function readValueOutcomes(
  root: string,
  summary: CampaignSummaryJson,
  surface: RiskSurfaceDocument
): Promise<AssessmentValueOutcomes | null> {
  const expected = summary.guided_sim_provenance?.run_sha256;
  if (!expected) return null;
  for (const file of await runDocuments(root)) {
    const raw = await readFile(file).catch(() => null);
    if (raw === null || sha256Hex(raw) !== expected) continue;
    return valueOutcomes(JSON.parse(raw.toString("utf8")) as RunDocument, surface);
  }
  return null;
}

async function runDocuments(root: string): Promise<string[]> {
  const artifacts = path.join(root, "sim", "artifacts");
  const entries = await readdir(artifacts, { withFileTypes: true }).catch(() => []);
  const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  return [root, ...names.sort(compareCodePoints).map((name) => path.join(artifacts, name))].map((dir) =>
    path.join(dir, "guided-sim-run.json")
  );
}

function valueOutcomes(run: RunDocument, surface: RiskSurfaceDocument): AssessmentValueOutcomes | null {
  if (surface.axes.some((axis) => axis.binning.method !== "value")) return null;
  const axes = surface.axes.map((axis) => axis.name);
  const statuses = mapIterationsToRuns(run, axes);
  type Tally = { value: AssessmentValueOutcome; order: number[]; broke: Map<string, { runs: number; seed: string }>; unjudged: Map<string, number> };
  const tallies = new Map<string, Tally>();

  run.iterations.forEach((iteration, index) => {
    const order = surface.axes.map((axis) => axis.bins.findIndex((bin) => bin.value === iteration.parameters?.[axis.name]));
    // The surface places no run off its grid, so neither does this.
    if (order.includes(-1)) return;
    const key = order.join(",");
    const tally: Tally = tallies.get(key) ?? {
      value: {
        coordinate: Object.fromEntries(axes.map((axis) => [axis, iteration.parameters![axis]!])),
        runs: 0,
        unfinished_runs: 0,
        broke: [],
        unjudged: []
      },
      order,
      broke: new Map(),
      unjudged: new Map()
    };
    tallies.set(key, tally);
    const status = statuses[index]!;
    tally.value.runs += 1;
    if (status.status === "error" || status.stoppedAfterBreach) tally.value.unfinished_runs += 1;
    for (const invariant of new Set(iteration.invariant_fires ?? [])) {
      const seen = tally.broke.get(invariant) ?? { runs: 0, seed: iteration.seed };
      tally.broke.set(invariant, { ...seen, runs: seen.runs + 1 });
    }
    for (const invariant of iteration.step_checked_invariants ?? []) {
      const changes = (iteration.invariant_steps ?? []).filter((entry) => entry.invariant === invariant);
      if (changes.length === 1 && changes[0]!.outcome === "unavailable" && changes[0]!.step === 0) {
        tally.unjudged.set(invariant, (tally.unjudged.get(invariant) ?? 0) + 1);
      }
    }
  });

  const byName = <T extends { invariant: string }>(entries: T[]) =>
    entries.sort((a, b) => compareCodePoints(a.invariant, b.invariant));
  return {
    schema_version: VALUE_OUTCOMES_SCHEMA_VERSION,
    axes,
    values: [...tallies.values()]
      .sort((a, b) => {
        const at = a.order.findIndex((bin, axis) => bin !== b.order[axis]);
        return at === -1 ? 0 : a.order[at]! - b.order[at]!;
      })
      .map(({ value, broke, unjudged }) => ({
        ...value,
        broke: byName([...broke].map(([invariant, entry]) => ({ invariant, ...entry }))),
        unjudged: byName([...unjudged].map(([invariant, runs]) => ({ invariant, runs })))
      }))
  };
}
