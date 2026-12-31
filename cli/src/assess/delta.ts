// The Delta: what changed between two Assessments of the same declared region
// in one Workspace. The Engine computes it from the Engine Output and the
// Assessment Context of both, so it is deterministic and never agent-written;
// the Skill copies it into the new Assessment Context verbatim, and the gate
// recomputes it on a rerun.

import { readdir } from "node:fs/promises";
import path from "node:path";

import {
  ASSESSMENT_CONTEXT_FILE,
  COMPOSED_REPORT_FILE,
  checkContext,
  checkEngineOutput,
  readOptional,
  reportHeadings,
  sectionBody,
  type AssessmentContext
} from "./context.js";
import { ASSESSMENT_SCHEMA_VERSION, type AssessmentModel } from "./model.js";
import { canonicalJson, type JsonValue } from "../state-pack/json.js";
import type { CommandError } from "../contract/index.js";
import { compareCodePoints } from "../compare.js";

export type MetricValue = string | number | boolean | null;

export interface MetricMove {
  metric: string;
  previous: MetricValue;
  current: MetricValue;
}

export type Delta = NonNullable<AssessmentContext["delta"]>;

/** An Assessment directory whose Engine Output is intact and whose Assessment Context is valid. */
export interface LoadedAssessment {
  /** The directory's own name, which the Delta records as `previous`. */
  name: string;
  label: string;
  model: AssessmentModel;
  context: AssessmentContext;
}

export async function loadAssessment(
  dir: string,
  label: string,
  rerun: string
): Promise<{ ok: true; assessment: LoadedAssessment } | { ok: false; problems: CommandError[] }> {
  const problems: CommandError[] = [];
  const at = { dir, label, rerun };
  const model = await checkEngineOutput(at, problems);
  if (model !== null && model.schema_version !== ASSESSMENT_SCHEMA_VERSION) {
    problems.push({
      code: "delta_engine_output_unsupported",
      message: `${label} assessment.json schema_version is ${JSON.stringify(model.schema_version ?? null)}, expected ${JSON.stringify(ASSESSMENT_SCHEMA_VERSION)}`,
      next: `render ${label} again with the pinned Engine, ${rerun}`
    });
  }
  const context = await checkContext(at, problems, model?.reproduction?.flows_per_iteration);
  if (problems.length > 0 || model === null || context === null) return { ok: false, problems };
  return { ok: true, assessment: { name: path.basename(dir), label, model, context } };
}

/**
 * The declared region an Assessment ran: its Depth, the flow calls each run
 * made when recorded, and what the Engine Output says was swept (axes, bins,
 * seed policy and run budget), or, for a correctness Assessment, how many
 * guided-sim iterations ran.
 */
export function regionOf({ model, context }: LoadedAssessment): Record<string, JsonValue> {
  const probed = model.coverage_statement.probed;
  const flows = model.reproduction.flows_per_iteration;
  const perRun: Record<string, JsonValue> = flows === undefined ? {} : { flows_per_iteration: flows };
  if (probed.kind === "swept-gradient") {
    return {
      depth: context.depth,
      ...perRun,
      shape: "cartography",
      seed_policy: probed.seed_policy,
      run_budget: probed.run_budget,
      axes: probed.axes.map((axis) => ({
        axis: axis.axis,
        range: axis.range as unknown as JsonValue,
        granularity: axis.granularity as unknown as JsonValue
      }))
    };
  }
  return { depth: context.depth, ...perRun, shape: "correctness", iterations: probed.guided_sim?.iterations ?? null };
}

/** Whether two Assessments ran one region of one program, which is what a Delta compares. */
export function sameRegion(a: LoadedAssessment, b: LoadedAssessment): boolean {
  return canonicalJson(regionOf(a)) === canonicalJson(regionOf(b)) && programDifference(a, b) === null;
}

/** What differs between two regions, in words: `Depth: default, then deep`. */
export function regionDifferences(previous: LoadedAssessment, current: LoadedAssessment): string[] {
  const before = regionOf(previous);
  const after = regionOf(current);
  const words: Record<string, string> = {
    depth: "Depth",
    shape: "kind of Assessment",
    seed_policy: "seeds",
    run_budget: "number of runs",
    flows_per_iteration: "flows per run",
    axes: "tested values",
    iterations: "number of runs"
  };
  const show = (region: Record<string, JsonValue>, field: string): string => {
    const value = region[field] ?? null;
    if (value === null) return "not recorded";
    if (field !== "axes") return String(value);
    return (current.model.surface && previous.model.surface ? [previous, current] : [])
      .filter((entry) => (region === before ? entry === previous : entry === current))
      .flatMap((entry) => entry.model.surface!.axes)
      .map((axis) => `${axis.name} ${axis.bins.map((bin) => bin.label).join(", ")}`)
      .join("; ");
  };
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((field) => canonicalJson(before[field] ?? null) !== canonicalJson(after[field] ?? null))
    .map((field) => `${words[field] ?? field}: ${show(before, field)}, then ${show(after, field)}`);
}

/**
 * Why two Assessments are not of the same program, or null when they are.
 * Program ids decide it: one run may load a program the other did not, such as
 * a new dependency, but each must not have its own. An Assessment from before
 * ids were recorded is told apart by family and protocol name instead.
 */
export function programDifference(previous: LoadedAssessment, current: LoadedAssessment): string | null {
  const before = programIds(previous);
  const after = programIds(current);
  if (before.length > 0 && after.length > 0) {
    const same = before.every((id) => after.includes(id)) || after.every((id) => before.includes(id));
    return same ? null : `they ran different programs: ${before.join(", ")}, then ${after.join(", ")}`;
  }
  if (previous.context.family !== current.context.family) {
    return `they are of different families: ${previous.context.family}, then ${current.context.family}`;
  }
  const [was, now] = [previous.model.protocol.name, current.model.protocol.name];
  return was === now ? null : `they name different protocols and record no program id to match: ${was}, then ${now}`;
}

function programIds({ model }: LoadedAssessment): string[] {
  return (model.tested?.programs ?? []).map((program) => program.program_id);
}

/** What moved between the two runs besides their results: `null` when an Assessment does not record it. */
export function testedChanges(
  previous: LoadedAssessment,
  current: LoadedAssessment
): { program_changed: boolean | null; simulation_changed: boolean | null } {
  const before = previous.model.tested;
  const after = current.model.tested;
  if (!before || !after) return { program_changed: null, simulation_changed: null };
  const binaries = (tested: typeof before) => canonicalJson(tested.programs as unknown as JsonValue);
  return {
    program_changed: before.programs.length > 0 && after.programs.length > 0 ? binaries(before) !== binaries(after) : null,
    simulation_changed: before.sim_inputs_sha256 !== after.sim_inputs_sha256
  };
}

/** Whether a sweep of listed values left out which invariant broke at each, as Engines did before they recorded it. */
export function lacksValueRecord({ model }: LoadedAssessment): boolean {
  return model.surface !== null && model.value_outcomes === undefined && model.surface.axes.every((axis) => axis.binning.method === "value");
}

/** Compare two Assessments of the same region. Every list is sorted, so equal inputs give equal bytes. */
export function computeDelta(previous: LoadedAssessment, current: LoadedAssessment): Delta {
  const before = metricsOf(previous);
  const after = metricsOf(current);
  const metric_moves = [...new Set([...before.keys(), ...after.keys()])]
    .sort(compareCodePoints)
    .map((metric) => ({ metric, previous: before.get(metric) ?? null, current: after.get(metric) ?? null }))
    .filter((move) => move.previous !== move.current);

  const gapsBefore = new Set(previous.context.gaps.map((gap) => gap.subject));
  const gapsAfter = new Set(current.context.gaps.map((gap) => gap.subject));
  const known = new Set(instructionsOf(previous.context));
  const exercised = new Set(current.context.coverage.instructions.exercised);

  return {
    previous: previous.name,
    metric_moves,
    gaps_opened: [...gapsAfter].filter((subject) => !gapsBefore.has(subject)).sort(compareCodePoints),
    gaps_closed: [...gapsBefore].filter((subject) => !gapsAfter.has(subject)).sort(compareCodePoints),
    new_instructions: instructionsOf(current.context)
      .filter((instruction) => !known.has(instruction))
      .sort(compareCodePoints)
      .map((instruction) => ({ instruction, exercised: exercised.has(instruction) }))
  };
}

/** The figures a Delta compares, keyed by a stable metric name. */
function metricsOf({ model, context }: LoadedAssessment): Map<string, MetricValue> {
  const metrics = new Map<string, MetricValue>();
  metrics.set("verdict", model.verdict.value);
  for (const [field, value] of Object.entries(model.totals ?? {})) metrics.set(`totals.${field}`, value);

  if (model.surface && model.surface_highlights) {
    metrics.set("surface.worst_cell_failure_rate", model.surface_highlights.worst_cell_failure_rate);
    metrics.set("surface.safe_region_status", model.surface_highlights.safe_region_status);
    const labels = new Map(model.surface.axes.map((axis) => [axis.name, axis.bins.map((bin) => bin.label)]));
    for (const cell of model.surface.cells) {
      const coords = cell.coords.map((coord) => `${coord.axis}=${labels.get(coord.axis)?.[coord.bin_index]}`);
      const key = `cell[${coords.join(",")}]`;
      metrics.set(`${key}.invariant_failure_rate`, cell.invariant_failure_rate);
      for (const [metric, stats] of Object.entries(cell.metrics)) {
        metrics.set(`${key}.${metric}.p10`, stats.p10);
        metrics.set(`${key}.${metric}.p50`, stats.p50);
        metrics.set(`${key}.${metric}.p90`, stats.p90);
      }
    }
  }

  const guidedSim = model.correctness?.guided_sim;
  if (guidedSim) {
    for (const field of ["iterations", "flows", "tx_success", "expected_errors", "unexpected_errors", "errors", "panics"] as const) {
      metrics.set(`guided_sim.${field}`, guidedSim[field]);
    }
    for (const { flow, count } of guidedSim.flow_counts) metrics.set(`flow[${flow}].count`, count);
  }

  for (const inv of context.invariants) metrics.set(`invariant[${inv.id}].outcome`, inv.outcome);
  return metrics;
}

function instructionsOf(context: AssessmentContext): string[] {
  return [...context.coverage.instructions.exercised, ...context.coverage.instructions.not_exercised];
}


/**
 * The rerun half of the gate. Assessments in one Workspace sit side by side
 * under names that sort in the order they were written; when an earlier one
 * ran the same region, this one must carry the Engine's Delta against the
 * latest such Assessment, verbatim, and its report a `## Delta` section.
 */
export async function checkRerunDelta(dir: string, label: string, problems: CommandError[]): Promise<void> {
  const rerun = `then rerun \`riptide validate ${label} --json\``;
  const loaded = await loadAssessment(dir, label, rerun);
  // An invalid Assessment is already reported by the rest of the gate.
  if (!loaded.ok) return;
  const current = loaded.assessment;
  const previous = await previousOverSameRegion(dir, label, current);
  const recorded = current.context.delta;

  if (recorded === undefined) {
    if (previous !== null) {
      problems.push({
        code: "validate_delta_missing",
        message:
          `${label} reruns the region of Assessment ${previous.name} but its Assessment Context has no Delta` +
          (refusedByEngine013(previous) || refusedByEngine013(current)
            ? "; `riptide delta` in Engine 0.13.0 refused an Assessment with a Breach replayed with --flows, and this Engine compares it"
            : ""),
        next:
          `run \`riptide delta ${previous.label} ${label} --json\`, copy data.delta into the Assessment Context ` +
          `as "delta" and add a \`## Delta\` section, ${rerun}`
      });
    }
    return;
  }

  if (previous === null || recorded.previous !== previous.name) {
    const named = previous === null ? await earlierAssessment(dir, label, recorded.previous) : null;
    problems.push({
      code: "validate_delta_previous_mismatch",
      message:
        previous === null
          ? `${label} records a Delta against ${recorded.previous}, but ${
              named === null
                ? "no earlier Assessment beside it ran the same region"
                : `the two are not comparable: ${programDifference(named, current) ?? regionDifferences(named, current).join("; ")}`
            }`
          : `${label} records a Delta against ${recorded.previous}, but the latest earlier Assessment over the same region is ${previous.name}`,
      next:
        previous === null
          ? `rerun what ${recorded.previous} ran to compare with it, or deliver ${label} as the first Assessment of its region: ` +
            `remove "delta" from the Assessment Context and the \`## Delta\` section, ${rerun}`
          : `run \`riptide delta ${previous.label} ${label} --json\` and copy data.delta into the Assessment Context, ${rerun}`
    });
  } else if (canonicalJson(recorded as unknown as JsonValue) !== canonicalJson(computeDelta(previous, current) as unknown as JsonValue)) {
    problems.push({
      code: "validate_delta_mismatch",
      message: `${label} records a Delta that differs from the Engine's comparison with Assessment ${previous.name}`,
      next: `never edit the Delta: run \`riptide delta ${previous.label} ${label} --json\` and copy data.delta verbatim, ${rerun}`
    });
  }

  const report = await readOptional(path.join(dir, COMPOSED_REPORT_FILE));
  if (report !== null) checkDeltaSection(report, recorded.previous, rerun, problems);
}

/** The latest Assessment beside `dir`, named before it, that ran the same region; null when there is none. */
async function previousOverSameRegion(
  dir: string,
  label: string,
  current: LoadedAssessment
): Promise<LoadedAssessment | null> {
  const parent = path.dirname(dir);
  const earlier = (await readdir(parent, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name < current.name)
    .map((entry) => entry.name)
    .sort(compareCodePoints)
    .reverse();
  for (const name of earlier) {
    const assessment = await earlierAssessment(dir, label, name);
    if (assessment !== null && sameRegion(assessment, current)) return assessment;
  }
  return null;
}

/** The Assessment called `name` beside `dir`, or null when there is none that is complete. */
async function earlierAssessment(dir: string, label: string, name: string): Promise<LoadedAssessment | null> {
  if (name !== path.basename(name)) return null;
  const beside = path.join(path.dirname(dir), name);
  if ((await readOptional(path.join(beside, ASSESSMENT_CONTEXT_FILE))) === null) return null;
  const loaded = await loadAssessment(beside, path.join(path.dirname(label), name), "");
  return loaded.ok ? loaded.assessment : null;
}

/** Engine 0.13.0 could not load an Assessment whose Breach replays with its recorded flows, so it left the Delta out. */
function refusedByEngine013({ model, context }: LoadedAssessment): boolean {
  return context.breaches.length > 0 && model.reproduction.flows_per_iteration !== undefined;
}

/** With a Delta, `## Delta` sits after `## Invariants` (and `## Breaches`), before `## Engine Output`, naming the previous Assessment. */
function checkDeltaSection(markdown: string, previous: string, rerun: string, problems: CommandError[]): void {
  const headings = reportHeadings(markdown);
  const at = headings.indexOf("Delta");
  if (at === -1) {
    problems.push({
      code: "validate_report_section_missing",
      message: `${COMPOSED_REPORT_FILE} has no \`## Delta\` section, but the Assessment Context records a Delta`,
      next: `add \`## Delta\` after \`## Invariants\` and any \`## Breaches\`, before \`## Engine Output\`, ${rerun}`
    });
    return;
  }
  const after = Math.max(headings.indexOf("Invariants"), headings.indexOf("Breaches"));
  if (!(at > after && at < headings.indexOf("Engine Output"))) {
    problems.push({
      code: "validate_report_section_order",
      message: `${COMPOSED_REPORT_FILE} \`## Delta\` must sit after \`## Invariants\` and any \`## Breaches\`, before \`## Engine Output\``,
      next: `move \`## Delta\` directly before \`## Engine Output\`, ${rerun}`
    });
  }
  if (!sectionBody(markdown, "Delta").includes(previous)) {
    problems.push({
      code: "validate_report_delta_unlinked",
      message: `${COMPOSED_REPORT_FILE} \`## Delta\` does not name the previous Assessment ${previous}`,
      next: `name Assessment ${previous} under \`## Delta\` with the metric moves, Gaps opened and closed, and new instructions, ${rerun}`
    });
  }
}
