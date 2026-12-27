import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

import { parseToml } from "../toml.js";

import { canonicalJson, sha256Hex } from "../state-pack/json.js";
import {
  buildRiskSurfaceDocument,
  serializeRiskSurface,
  type RiskSurfaceAxis,
  type RiskSurfaceRunInput
} from "../campaign/surface.js";
import type {
  CampaignSummaryJson,
  CampaignRetentionManifest,
  CampaignParameterSummary,
  GuidedSimRefusal,
  GuidedSimSkip,
  GuidedSimSkipReason,
  GuidedSimStepCheck,
  GuidedSimStoppedRun
} from "../campaign/aggregation.js";
import { valueOutcomes, type ValueOutcomeRun } from "../campaign/value-outcomes.js";
import { AXIS_CONTROLS, type AxisControl, type JsonScalar, type ParameterDistribution, type RetentionLabel } from "../campaign/schema.js";
import {
  buildExecutionHonestyReport,
  type ExecutionHonestyReport,
  type LifecycleConfig,
  type PositiveControlConfig
} from "./honesty-gates.js";
import { compareCodePoints } from "../compare.js";
import { sweepFailures, type SimManifestFinding } from "./manifest.js";
import type { RunFile, RunProgram, SummaryProvenance } from "./provenance.js";
import type { AnyPriceBreak, AnyPriceCall, AnyPriceLanded } from "./slippage-limits.js";

/**
 * Bridge: turn a guided-sim parameter sweep into the three cartography
 * artifacts (`campaign-summary.json`, `risk-surface.json`,
 * `retention-manifest.json`) that `riptide assess` renders as a risk-surface
 * heatmap. This is a pure producer over an existing `guided-sim-run.json`; it
 * reuses the canonical {@link buildRiskSurfaceDocument} builder and never
 * touches the campaign engine or the assess model, so the cartography byte
 * pins are unreachable from this path.
 *
 * The sweep coordinate per iteration comes from the runner-recorded
 * `iterations[].parameters` (see riptide-sim runner). A non-flat surface needs
 * the guided sim to record error-severity invariant fires (mapped to a cell
 * `fail`) and/or outcome metrics (mapped to cell percentiles).
 */

const CAMPAIGN_SUMMARY_FILE = "campaign-summary.json";
const RISK_SURFACE_FILE = "risk-surface.json";
const RETENTION_MANIFEST_FILE = "retention-manifest.json";
const RUNS_JSONL_FILE = "runs.jsonl";
const PARAMETERS_CSV_FILE = "parameters.csv";
const MARKDOWN_SUMMARY_FILE = "campaign-summary.md";

const CARTOGRAPHY_CLAIM_BOUNDARY =
  "Simulation evidence over the declared, fixed-seed guided-sim sweep region only — " +
  "not audit signoff, formal verification, complete protocol safety, or a mainnet prediction.";

export interface SweepConfig {
  name: string;
  values: number[];
  seedsPerValue: number;
  /** Who sets the single axis of the flat form; see {@link AxisControl}. */
  control?: AxisControl;
  axes?: SweepAxisConfig[];
}

export interface SweepAxisConfig {
  name: string;
  values: number[];
  control?: AxisControl;
}

export interface CartographyConfig {
  class: string;
  riskObjective: string;
}

/** Read `[sim.sweep]` from a sim manifest. Returns null when absent. */
/** A `[sim.sweep]` block that `sim lint` rejects: running it would ignore part of what it declares. */
export class SweepConfigError extends Error {
  readonly code = "sim_sweep_invalid";
  readonly next: string;
  constructor(manifestPath: string, failures: SimManifestFinding[]) {
    super(
      `[sim.sweep] in ${manifestPath} is invalid: ` +
        failures.map((failure) => `${failure.path}: ${failure.message}`).join("; ")
    );
    this.name = "SweepConfigError";
    this.next = `fix [sim.sweep] in ${manifestPath}; \`riptide sim lint ${path.dirname(manifestPath)}\` lists every problem`;
  }
}

/**
 * Read `[sim.sweep]` from a sim manifest. Null when absent; a block `sim lint`
 * rejects throws {@link SweepConfigError} instead of being read in part.
 */
export async function readSweepConfig(manifestPath: string): Promise<SweepConfig | null> {
  const block = await readSimBlock(manifestPath, "sweep");
  if (!block) return null;
  const failures = sweepFailures(block);
  if (failures.length > 0) throw new SweepConfigError(manifestPath, failures);
  const seedsPerValue =
    typeof block.seeds_per_value === "number" && Number.isInteger(block.seeds_per_value)
      ? Math.max(1, block.seeds_per_value)
      : 1;
  if (Array.isArray(block.axes)) {
    const axes = block.axes.map(readSweepAxis).filter((axis): axis is SweepAxisConfig => axis !== null);
    const first = axes[0];
    if (!first) return null;
    return { name: first.name, values: first.values, seedsPerValue, axes };
  }
  const name = typeof block.name === "string" ? block.name : null;
  const values = Array.isArray(block.values)
    ? block.values.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    : [];
  if (!name || values.length === 0) return null;
  const control = readAxisControl(block.control);
  return { name, values, seedsPerValue, ...(control ? { control } : {}) };
}

function readAxisControl(value: unknown): AxisControl | undefined {
  return (AXIS_CONTROLS as readonly unknown[]).includes(value) ? (value as AxisControl) : undefined;
}

/** Read `[sim.cartography]` from a sim manifest. Returns null when absent. */
export async function readCartographyConfig(
  manifestPath: string
): Promise<CartographyConfig | null> {
  const block = await readSimBlock(manifestPath, "cartography");
  if (!block) return null;
  const cls = typeof block.class === "string" ? block.class : null;
  const riskObjective =
    typeof block.risk_objective === "string" ? block.risk_objective : null;
  if (!cls || !riskObjective) return null;
  return { class: cls, riskObjective };
}

/** Return the declared swept axes, normalizing the legacy flat single-axis form. */
export function sweepAxes(sweep: SweepConfig): SweepAxisConfig[] {
  return sweep.axes && sweep.axes.length > 0
    ? sweep.axes
    : [{ name: sweep.name, values: sweep.values, ...(sweep.control ? { control: sweep.control } : {}) }];
}

/** Format a single-axis {@link SweepConfig} as the runner `--sweep name=v1,v2,...` flag value. */
export function formatSweepFlag(sweep: SweepConfig): string {
  const axes = sweepAxes(sweep);
  if (axes.length !== 1) {
    throw new Error("formatSweepFlag requires a single-axis sweep; use formatSweepFlags");
  }
  return formatSweepAxisFlag(axes[0]!);
}

/** Format a {@link SweepConfig} as repeatable runner `--sweep` flag values. */
export function formatSweepFlags(sweep: SweepConfig): string[] {
  return sweepAxes(sweep).map(formatSweepAxisFlag);
}

function formatSweepAxisFlag(axis: SweepAxisConfig): string {
  return `${axis.name}=${axis.values.join(",")}`;
}

function readSweepAxis(value: unknown): SweepAxisConfig | null {
  if (!isRecord(value)) return null;
  const name = typeof value.name === "string" ? value.name : null;
  const values = Array.isArray(value.values)
    ? value.values.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    : [];
  if (!name || values.length === 0) return null;
  const control = readAxisControl(value.control);
  return { name, values, ...(control ? { control } : {}) };
}

/**
 * The file `[sim.metrics]` names for the run document, resolved from the crate
 * folder as the runner resolves it; null when metrics are off or name none.
 */
export async function readMetricsFile(crateDir: string): Promise<string | null> {
  const block = await readSimBlock(path.join(crateDir, "Riptide.toml"), "metrics");
  if (!block || block.enabled !== true || typeof block.filename !== "string") return null;
  return path.resolve(crateDir, block.filename);
}

async function readSimBlock(
  manifestPath: string,
  key: "sweep" | "cartography" | "metrics"
): Promise<Record<string, unknown> | null> {
  if (!existsSync(manifestPath)) return null;
  let parsed: unknown;
  try {
    parsed = parseToml(await readFile(manifestPath, "utf8"), manifestPath);
  } catch {
    return null;
  }
  const sim = isRecord(parsed) ? parsed["sim"] : undefined;
  const block = isRecord(sim) ? sim[key] : undefined;
  return isRecord(block) ? block : null;
}

// ---------------------------------------------------------------------------
// guided-sim-run.json shape (only the fields the producer reads)
// ---------------------------------------------------------------------------

interface GuidedSimTxOutcome {
  label?: string | null;
  ok?: boolean;
  expected_error?: boolean;
  /** The program-under-test instructions the transaction sent, by IDL name. */
  instructions?: string[];
  /** Who the transaction was sent as: a persona id, or an author-given name. */
  actor?: string;
  error?: string | null;
  /** The refusing error's name, when the runtime could name it. */
  error_name?: string;
  /** What refused it, and the account Anchor named. Absent in runs from before the runtime recorded it. */
  refusal?: { kind: string; account?: string };
}

interface GuidedSimIteration {
  iteration: number;
  seed: string;
  status: string;
  panic?: boolean;
  /** The error the iteration stopped with, when it did not finish. */
  error?: string | null;
  /** Where it stopped: `end` is the end-of-run check, after every flow. */
  first_failure?: { stage?: string } | null;
  parameters?: Record<string, number>;
  /** In a swept iteration, every axis the sim read with `sweep_value`; absent from older runtimes. */
  sweep_axes_read?: string[];
  /** In a swept iteration, the value each recipe site on each axis gave; absent from older runtimes. */
  recipe_sweep_values?: Record<string, Record<string, number>>;
  /** Each trigger key an actor decided on this iteration, and whether it ever had a value. */
  trigger_observations?: Array<{ actor: string; persona: string; key: string; observed: boolean }>;
  metrics?: Record<string, number>;
  invariant_fires?: string[];
  /** Each change in what the checks after every flow step found. */
  invariant_steps?: Array<{
    invariant: string;
    step: number;
    outcome: "held" | "breached" | "unavailable";
    /** The service the check followed; absent when it followed the flow. */
    service?: string;
  }>;
  /** The invariants judged after flow steps; one with no `invariant_steps` entry held throughout. */
  step_checked_invariants?: string[];
  /** Persona actions skipped before sending, by instruction: an account they read was gone. */
  skipped?: Record<string, number>;
  /** Why each was skipped. Absent in runs from before the runtime recorded it. */
  skip_reasons?: Array<{ instruction: string; persona: string; missing: string; needed_for: string; unassigned?: boolean; count: number }>;
  tx_outcomes?: GuidedSimTxOutcome[];
}

interface GuidedSimRunDocument {
  status: string;
  base_seed: string;
  retained_failing_seed: string | null;
  /** How many iterations the run was asked for. */
  iterations_requested?: number;
  /** Absent in run documents written before the runner recorded it. */
  flows_per_iteration?: number;
  /**
   * What the runtime could record: when `instructions` / `actors` is true, a
   * run that sent nothing exercised nothing, rather than leaving the claims
   * unchecked. Absent in run documents written before the runner recorded it.
   */
  evidence?: { instructions?: boolean; actors?: boolean };
  /** Every invariant the sim declares a Firing Check for, its own included; absent in runs from before the runner recorded it. */
  declared_invariants?: string[];
  /** Every program the run loaded from a `.so`; absent in runs from before the runner recorded them. */
  programs?: RunProgram[];
  snapshots?: RunFile[];
  iterations: GuidedSimIteration[];
}

/**
 * Map a guided-sim iteration to its risk-surface run status. Economic failure
 * is a declared error-severity invariant fire — NOT an engine crash or a
 * returned execution error:
 * - any recorded invariant fire → `fail` (the solvency failure-rate signal)
 * - `panic` (engine fault) or `failed` (a non-panic returned error;
 *   `riptide-sim` runner marks these `failed`) → `error`, excluded from the
 *   failure rate so a flaky transaction can never inflate it
 * - otherwise → `pass`
 *
 * A cell's `invariant_failure_rate` therefore counts only `fail` runs, keeping
 * "the protocol breached solvency" strictly separate from "a transaction
 * errored unexpectedly".
 */
export function iterationStatus(iteration: GuidedSimIteration): RiskSurfaceRunInput["status"] {
  if ((iteration.invariant_fires ?? []).length > 0) return "fail";
  if (!iterationFinished(iteration)) return "error";
  return "pass";
}

/** Whether the iteration ran all its flows; one that stopped with an error or panic did not. */
function iterationFinished(iteration: GuidedSimIteration): boolean {
  return !(iteration.panic === true || iteration.status === "panic" || iteration.status === "failed");
}

/**
 * The metrics of an iteration that ran all its flows. One that stopped early
 * recorded only what it reached, so its values would read as an outcome.
 */
function finishedMetrics(iteration: GuidedSimIteration): Record<string, number> | null {
  return iterationFinished(iteration) ? (iteration.metrics ?? {}) : null;
}

/**
 * What each iteration says about each invariant, for the per-value outcomes.
 * `generated` is what the generated semantic check judges, or null when that is
 * not known: only then can a run whose check reported an error be read for
 * more than the invariants it broke.
 */
export function valueOutcomeRuns(
  runDoc: GuidedSimRunDocument,
  generated: string[] | null
): { runs: ValueOutcomeRun[]; invariants: string[]; complete: boolean } {
  const invariants = [
    ...new Set([
      ...(generated ?? []),
      ...(runDoc.declared_invariants ?? []),
      ...runDoc.iterations.flatMap((iteration) => [...(iteration.invariant_fires ?? []), ...(iteration.step_checked_invariants ?? [])])
    ])
  ];
  const runs = runDoc.iterations.map((iteration): ValueOutcomeRun => {
    const end = iterationFinished(iteration) ? "checked" : stoppedAtEndCheck(iteration) ? "check-error" : "unfinished";
    const broke = [...new Set(iteration.invariant_fires ?? [])];
    const judged = end === "checked" ? invariants : end === "check-error" ? judgedDespiteError(iteration, generated ?? []) : [];
    return {
      coordinate: iteration.parameters ?? {},
      seed: iteration.seed,
      end,
      broke,
      unnamedBreak: signsOfBreak(iteration).some((invariant) => !broke.includes(invariant)),
      held: judged.filter((invariant) => !broke.includes(invariant) && !neverJudged(iteration, invariant))
    };
  });
  return { runs, invariants, complete: runDoc.declared_invariants !== undefined };
}

/** The invariants a run says broke anywhere but in its fires: its error, and what the checks after flow steps found. */
function signsOfBreak(iteration: GuidedSimIteration): string[] {
  const violated = (iteration.error ?? "").matchAll(/invariant `([^`]+)` violated at tick \d+/g);
  const breached = (iteration.invariant_steps ?? []).filter((entry) => entry.outcome === "breached");
  return [...[...violated].map((match) => match[1]!), ...breached.map((entry) => entry.invariant)];
}

/** Whether every flow ran and the end-of-run check is what returned the error. */
function stoppedAtEndCheck(iteration: GuidedSimIteration): boolean {
  return iteration.first_failure?.stage === "end" && iteration.panic !== true && iteration.status === "failed";
}

/**
 * The invariants an end-of-run check judged before it returned its error. The
 * generated semantic check judges every one of its invariants and then lists
 * those that broke at severity `error` and those it could not judge, so an
 * error that is that list, and names nothing else, leaves the others judged. A
 * violation it names that the run did not also record as a fire contradicts it.
 * Any other error came from the simulation's own check, which may have
 * returned before or after the generated one.
 */
function judgedDespiteError(iteration: GuidedSimIteration, generated: string[]): string[] {
  const violated = /^invariant `([^`]+)` violated at tick \d+(?:; |$)/;
  const unjudged = /(?:^|; )invariant `([^`]+)` could not be judged at tick \d+: /g;
  let rest = iteration.error ?? "";
  const named: string[] = [];
  for (let match = violated.exec(rest); match !== null; match = violated.exec(rest)) {
    named.push(match[1]!);
    rest = rest.slice(match[0].length);
  }
  const open = [...rest.matchAll(unjudged)];
  if (rest !== "" && open[0]?.index !== 0) return [];
  const notJudged = open.map((match) => match[1]!);
  if (![...named, ...notJudged].every((invariant) => generated.includes(invariant)) || named.length + notJudged.length === 0) return [];
  if (!named.every((invariant) => iteration.invariant_fires?.includes(invariant))) return [];
  return generated.filter((invariant) => !notJudged.includes(invariant));
}

/** Whether no check after a flow step could read what `invariant` needs. */
function neverJudged(iteration: GuidedSimIteration, invariant: string): boolean {
  const changes = (iteration.invariant_steps ?? []).filter((entry) => entry.invariant === invariant);
  return changes.length === 1 && changes[0]!.outcome === "unavailable" && changes[0]!.step === 0;
}

/** The runs that broke an invariant and then stopped with an error. */
export function stoppedAfterBreach(runDoc: GuidedSimRunDocument): GuidedSimStoppedRun[] {
  return runDoc.iterations
    .filter((iteration) => iterationStatus(iteration) === "fail" && !iterationFinished(iteration))
    .map((iteration) => ({
      iteration: iteration.iteration,
      parameters: iteration.parameters ?? {},
      invariants: [...new Set(iteration.invariant_fires ?? [])].sort(compareCodePoints),
      error: (iteration.error ?? (iteration.panic === true || iteration.status === "panic" ? "panic" : "failed")).split("\n")[0]!.slice(0, 200)
    }));
}

/**
 * Map sweep iterations to {@link RiskSurfaceRunInput}[] for the surface builder.
 *
 * `axisNames` is every declared swept axis (a bare string is accepted for the
 * single-axis case). EVERY axis coordinate the iteration recorded is carried
 * into `sampledParameters` — load-bearing, because `placeRun` (surface.ts) drops
 * any run missing a value for any declared axis, so a 2-D run that omitted one
 * axis would silently vanish from the grid. A single axis yields exactly the
 * same `{ [name]: value }` shape (or `{}` when unrecorded) as before.
 */
export function mapIterationsToRuns(
  doc: GuidedSimRunDocument,
  axisNames: string | string[]
): RiskSurfaceRunInput[] {
  const names = Array.isArray(axisNames) ? axisNames : [axisNames];
  return doc.iterations.map((iteration, index) => {
    const finished = finishedMetrics(iteration);
    const metrics = finished ?? {};
    const sampledParameters: Record<string, JsonScalar> = {};
    for (const name of names) {
      const coordinate = iteration.parameters?.[name];
      if (coordinate !== undefined) sampledParameters[name] = coordinate;
    }
    const badDebt = numberOrNull(metrics["bad_debt"]);
    const status = iterationStatus(iteration);
    return {
      runIndex: index,
      status,
      ...(status === "fail" && finished === null ? { stoppedAfterBreach: true } : {}),
      sampledParameters,
      badDebt,
      utilization: numberOrNull(metrics["utilization"]),
      tvl: numberOrNull(metrics["tvl"]),
      availableLiquidity: numberOrNull(metrics["available_liquidity"]),
      // Generic-class surface metric; prefer an explicit risk_score, else fall
      // back to bad_debt so a non-lending sweep still shows a metric gradient.
      riskScore: finished === null ? null : (numberOrNull(metrics["risk_score"]) ?? badDebt ?? 0)
    };
  });
}

/**
 * One discrete distribution per declared axis, each over its swept values with
 * uniform weights. The surface builder derives an axis from every entry that
 * yields ≥ 2 bins, so a 2-D sweep produces a 2-D cell grid. A single-axis sweep
 * emits exactly the one `{ [name]: … }` entry it did before.
 */
export function buildSweepAxisDistribution(
  sweep: SweepConfig
): Record<string, ParameterDistribution> {
  const distributions: Record<string, ParameterDistribution> = {};
  for (const axis of sweepAxes(sweep)) {
    distributions[axis.name] = {
      distribution: "discrete",
      values: axis.values as JsonScalar[],
      weights: axis.values.map(() => 1),
      ...(axis.control ? { control: axis.control } : {})
    };
  }
  return distributions;
}

export interface EmitCartographyInput {
  runDoc: GuidedSimRunDocument;
  sweep: SweepConfig;
  cartography: CartographyConfig;
  /** Declared positive-control coordinate; drives the positive-control gate. */
  positiveControl?: PositiveControlConfig | null;
  /** Declared lifecycle flows; drives the lifecycle-executed gate. */
  lifecycle?: LifecycleConfig | null;
  /** The sim crate the sweep ran, relative to the output directory, so readiness ties the surface to it. */
  simCrate?: string;
  /** The adapter personas that can act, from the crate's generated-from.json; drives the personas-acted gate. */
  actingPersonas?: string[] | null;
  /** The invariants the crate's generated semantic check judges, from its adapter; null when that is not known. */
  checkedInvariants?: string[] | null;
  /** The instructions sent at any price, from the crate's generated-from.json; null when it does not say. */
  anyPrice?: AnyPriceCall[] | null;
  /** What the run was verified to come from, so readiness can tell whether the crate still matches it. */
  provenance?: SummaryProvenance;
}

export interface CartographyArtifacts {
  campaignSummary: CampaignSummaryJson;
  riskSurfaceJson: string;
  retentionManifest: CampaignRetentionManifest;
  campaignId: string;
  campaignDigest: string;
}

/**
 * Build the three cartography artifacts in memory. Deterministic: identity ids
 * are hashed from declared inputs (not wall-clock/paths), all artifact paths
 * are relative, and the surface is serialized with the canonical builder.
 */
export function buildCartographyArtifacts(input: EmitCartographyInput): CartographyArtifacts {
  const { runDoc, sweep, cartography } = input;
  const axes = sweepAxes(sweep);
  const runs = mapIterationsToRuns(
    runDoc,
    axes.map((axis) => axis.name)
  );
  const parameters = buildSweepAxisDistribution(sweep);

  // Identity hashed from the declared, path-independent inputs. The single-axis
  // case keeps the exact legacy `{ name, values, seeds_per_value }` shape so its
  // digest — and therefore the whole surface — stays byte-identical; a 2-D+
  // sweep hashes an ordered `axes` list instead.
  const identityPayload = {
    base_seed: runDoc.base_seed,
    class: cartography.class,
    risk_objective: cartography.riskObjective,
    // A declared control changes the claim, so it joins the identity; an
    // undeclared one leaves the legacy payload untouched.
    sweep:
      axes.length === 1
        ? {
            name: axes[0]!.name,
            values: axes[0]!.values,
            seeds_per_value: sweep.seedsPerValue,
            ...(axes[0]!.control ? { control: axes[0]!.control } : {})
          }
        : {
            axes: axes.map((axis) => ({
              name: axis.name,
              values: axis.values,
              ...(axis.control ? { control: axis.control } : {})
            })),
            seeds_per_value: sweep.seedsPerValue
          }
  };
  const campaignDigest = sha256Hex(
    canonicalJson(identityPayload as unknown as Parameters<typeof canonicalJson>[0])
  );
  const campaignId = `guided-sim-${campaignDigest.slice(0, 16)}`;
  const name =
    axes.length === 1
      ? `${axes[0]!.name} sweep`
      : `${axes.map((axis) => axis.name).join(" x ")} sweep`;
  const seedPolicyDisplay = `fixed:${runDoc.base_seed}`;
  const requestedRuns = runs.length;

  const surface = buildRiskSurfaceDocument({
    campaign: {
      campaignId,
      campaignDigest,
      name,
      semanticClass: cartography.class,
      riskObjective: cartography.riskObjective,
      seedPolicyDisplay,
      runBudget: requestedRuns,
      requestedRuns
    },
    parameters,
    runs
  });
  const riskSurfaceJson = serializeRiskSurface(surface);

  // Execution-honesty gates: evaluated where the producer knows the run, and
  // recorded into the (guided-sim only) summary so `riptide assess` can
  // re-verify and block emit on a failed gate. The determinism gate is seeded
  // with the surface hash for re-verification at the surface→assess boundary.
  const executionHonesty: ExecutionHonestyReport = buildExecutionHonestyReport({
    runDoc,
    positiveControl: input.positiveControl ?? null,
    lifecycle: input.lifecycle ?? null,
    surfaceSha256: sha256Hex(riskSurfaceJson),
    stepChecks: stepChecks(runDoc),
    actingPersonas: input.actingPersonas ?? null,
    sweptAxes: sweepAxes(input.sweep).map((axis) => axis.name)
  });

  const campaignSummary = synthesizeCampaignSummary({
    campaignId,
    campaignDigest,
    name,
    cartography,
    seedPolicyDisplay,
    sweep,
    runs,
    runDoc,
    surfaceAxes: surface.axes,
    executionHonesty,
    checkedInvariants: input.checkedInvariants ?? null,
    anyPrice: input.anyPrice ?? null,
    ...(input.simCrate !== undefined ? { simCrate: input.simCrate } : {}),
    ...(input.provenance !== undefined ? { provenance: input.provenance } : {})
  });

  const retentionManifest: CampaignRetentionManifest = {
    schema_version: "campaign-retention-manifest.v1",
    campaign_id: campaignId,
    campaign_digest: campaignDigest,
    campaign_name: name,
    class: cartography.class,
    risk_objective: cartography.riskObjective,
    requested_labels: [] as RetentionLabel[],
    artifacts: { risk_surface: RISK_SURFACE_FILE },
    entries: [],
    warnings: [
      "Guided-sim sweep evidence: retained cases are the failing iterations' seeds in guided-sim-run.json."
    ]
  };

  return { campaignSummary, riskSurfaceJson, retentionManifest, campaignId, campaignDigest };
}

interface SynthesizeSummaryInput {
  campaignId: string;
  campaignDigest: string;
  name: string;
  cartography: CartographyConfig;
  seedPolicyDisplay: string;
  sweep: SweepConfig;
  runs: RiskSurfaceRunInput[];
  runDoc: GuidedSimRunDocument;
  surfaceAxes: RiskSurfaceAxis[];
  executionHonesty: ExecutionHonestyReport;
  checkedInvariants: string[] | null;
  anyPrice: AnyPriceCall[] | null;
  simCrate?: string;
  provenance?: SummaryProvenance;
}

/** How many runs the sweep declares: every combination of its values, at every seed. */
function declaredRuns(sweep: SweepConfig): number {
  return sweepAxes(sweep).reduce((runs, axis) => runs * axis.values.length, sweep.seedsPerValue);
}

/** Collect the recorded values of one metric key across all iterations. */
function metricSeries(runDoc: GuidedSimRunDocument, key: string): number[] {
  const series: number[] = [];
  for (const iteration of runDoc.iterations) {
    const value = finishedMetrics(iteration)?.[key];
    if (typeof value === "number" && Number.isFinite(value)) series.push(value);
  }
  return series;
}

/** Lending observation keys, in canonical order, that some iteration recorded. */
function presentLendingObservations(runDoc: GuidedSimRunDocument): string[] {
  const canonical = ["bad_debt", "utilization", "tvl", "available_liquidity", "liquidations"];
  return canonical.filter((key) => metricSeries(runDoc, key).length > 0);
}

/**
 * Distinct protocol flows exercised across the sweep, read from the transaction
 * labels the guided sim recorded. Invariant-check transactions (`invariant:*`)
 * are excluded. Sorted for deterministic output. Lets the report name the real
 * flows (`open_swap`, `liquidate_position`, …) instead of an opaque single
 * dispatch, without per-flow failure attribution.
 */
export function exercisedFlows(runDoc: GuidedSimRunDocument): string[] {
  const labels = new Set<string>();
  for (const iteration of runDoc.iterations) {
    for (const tx of iteration.tx_outcomes ?? []) {
      const label = typeof tx.label === "string" ? tx.label.trim() : "";
      if (label.length === 0) continue;
      if (label.startsWith("invariant:")) continue;
      labels.add(label);
    }
  }
  return [...labels].sort((a, b) => compareCodePoints(a, b));
}

/**
 * The program instructions the run exercised: those a successful transaction
 * sent, named by the runtime from their discriminators. `undefined` when the
 * run could not name instructions (no namer registered, or a run from before
 * the runtime recorded them), so coverage claims go unchecked rather than
 * judged against no evidence.
 */
export function exercisedInstructions(runDoc: GuidedSimRunDocument): string[] | undefined {
  let named = runDoc.evidence?.instructions === true;
  const exercised = new Set<string>();
  for (const iteration of runDoc.iterations) {
    for (const tx of iteration.tx_outcomes ?? []) {
      if (!Array.isArray(tx.instructions) || tx.instructions.length === 0) continue;
      named = true;
      if (tx.ok !== true || tx.expected_error === true) continue;
      for (const name of tx.instructions) exercised.add(name);
    }
  }
  return named ? [...exercised].sort((a, b) => compareCodePoints(a, b)) : undefined;
}

/**
 * Which of `calls` the run landed, and where an invariant broke in runs that
 * landed one, in the order the values ran. A transaction counts for a call only
 * when one of the call's personas sent it; another persona's has a limit.
 * `undefined` when the run could not name instructions.
 */
export function anyPriceLanded(runDoc: GuidedSimRunDocument, calls: AnyPriceCall[]): AnyPriceLanded | undefined {
  if (exercisedInstructions(runDoc) === undefined) return undefined;
  const sorted = (names: Iterable<string>) => [...new Set(names)].sort(compareCodePoints);
  /** Over the whole run: who landed each instruction at any price, and which landed without saying who sent it. */
  const senders = new Map<string, Set<string>>();
  const unnamed = new Set<string>();
  const landed = (iteration: GuidedSimIteration) => {
    const [sent, unclear] = [new Set<string>(), new Set<string>()];
    for (const tx of iteration.tx_outcomes ?? []) {
      if (tx.ok !== true || tx.expected_error === true) continue;
      for (const { instruction, personas } of calls) {
        if (!tx.instructions?.includes(instruction)) continue;
        if (!tx.actor) unclear.add(instruction);
        else if (personas.includes(tx.actor)) {
          sent.add(instruction);
          senders.set(instruction, new Set([...(senders.get(instruction) ?? []), tx.actor]));
        }
      }
    }
    for (const name of unclear) unnamed.add(name);
    return { sent, unclear };
  };
  const breaks = new Map<string, AnyPriceBreak>();
  for (const iteration of runDoc.iterations) {
    const run = landed(iteration);
    const coordinate = iteration.parameters ?? {};
    for (const invariant of new Set(iteration.invariant_fires ?? [])) {
      const key = canonicalJson({ invariant, coordinate });
      const entry = breaks.get(key) ?? { invariant, coordinate, broke: 0, seeds: [], sent: [], unclear_seeds: [], unclear: [] };
      const known = run.sent.size > 0;
      breaks.set(key, {
        ...entry,
        broke: entry.broke + 1,
        ...(known ? { seeds: [...entry.seeds, iteration.seed], sent: sorted([...entry.sent, ...run.sent]) } : {}),
        ...(!known && run.unclear.size > 0
          ? { unclear_seeds: [...entry.unclear_seeds, iteration.seed], unclear: sorted([...entry.unclear, ...run.unclear]) }
          : {})
      });
    }
  }
  return {
    calls: calls
      .map((call) => ({ ...call, personas: call.personas.filter((persona) => senders.get(call.instruction)?.has(persona)) }))
      .filter((call) => call.personas.length > 0),
    unclear: calls.filter((call) => unnamed.has(call.instruction) && !senders.has(call.instruction)),
    breaks: [...breaks.values()].filter((entry) => entry.seeds.length > 0 || entry.unclear_seeds.length > 0)
  };
}

/**
 * The actors the run exercised: those a successful transaction was sent as.
 * `undefined` when the run could not record actors (a run from before the
 * runtime recorded them), so actor claims go unchecked.
 */
export function exercisedActors(runDoc: GuidedSimRunDocument): string[] | undefined {
  let named = runDoc.evidence?.actors === true;
  const exercised = new Set<string>();
  for (const iteration of runDoc.iterations) {
    for (const tx of iteration.tx_outcomes ?? []) {
      if (typeof tx.actor !== "string" || tx.actor.length === 0) continue;
      named = true;
      if (tx.ok === true && tx.expected_error !== true) exercised.add(tx.actor);
    }
  }
  return named ? [...exercised].sort((a, b) => compareCodePoints(a, b)) : undefined;
}

/**
 * The transactions the program refused that the sim did not declare as
 * expected (`expect_error`), grouped by instruction and error, most frequent
 * first. A persona refused by the program may be the program working as
 * designed or a defect; the Assessment shows them so a reader can tell.
 */
/**
 * The persona actions the runtime skipped before sending, because an account
 * they read was gone (an offer already taken, a position closed), counted by
 * instruction, most frequent first.
 */
export function skippedActions(runDoc: GuidedSimRunDocument): GuidedSimSkip[] {
  const counts = new Map<string, number>();
  const reasons = new Map<string, Map<string, GuidedSimSkipReason>>();
  for (const iteration of runDoc.iterations) {
    for (const [instruction, count] of Object.entries(iteration.skipped ?? {})) {
      counts.set(instruction, (counts.get(instruction) ?? 0) + count);
    }
    for (const entry of iteration.skip_reasons ?? []) {
      const byKey = reasons.get(entry.instruction) ?? new Map<string, GuidedSimSkipReason>();
      const key = JSON.stringify([entry.persona, entry.missing, entry.needed_for, entry.unassigned === true]);
      const reason: GuidedSimSkipReason = byKey.get(key) ?? {
        persona: entry.persona,
        missing: entry.missing,
        needed_for: entry.needed_for,
        ...(entry.unassigned === true ? { unassigned: true as const } : {}),
        count: 0
      };
      reason.count += entry.count;
      byKey.set(key, reason);
      reasons.set(entry.instruction, byKey);
    }
  }
  return [...counts]
    .map(([instruction, count]) => {
      const why = [...(reasons.get(instruction)?.values() ?? [])].sort(
        (a, b) =>
          b.count - a.count ||
          compareCodePoints(a.persona, b.persona) ||
          compareCodePoints(a.missing, b.missing) ||
          compareCodePoints(a.needed_for, b.needed_for)
      );
      return { instruction, count, ...(why.length ? { reasons: why } : {}) };
    })
    .sort((a, b) => b.count - a.count || compareCodePoints(a.instruction, b.instruction));
}

/**
 * For each invariant judged after flow steps, across the completed runs: how
 * often it broke, the step it first broke at, how often it recovered, and how
 * often it could never be judged. A run that errored is no evidence either way.
 */
export function stepChecks(runDoc: GuidedSimRunDocument): GuidedSimStepCheck[] {
  type Tally = { runs: number; breached: number[]; afterService: Map<string, number>; recovered: number; unjudged: number };
  const tallies = new Map<string, Tally>();
  for (const iteration of runDoc.iterations) {
    if (iterationStatus(iteration) === "error") continue;
    for (const invariant of iteration.step_checked_invariants ?? []) {
      const fresh: Tally = { runs: 0, breached: [], afterService: new Map(), recovered: 0, unjudged: 0 };
      const tally = tallies.get(invariant) ?? fresh;
      tally.runs += 1;
      const changes = (iteration.invariant_steps ?? []).filter((entry) => entry.invariant === invariant);
      const firstBreach = changes.find((entry) => entry.outcome === "breached");
      if (firstBreach) {
        tally.breached.push(firstBreach.step);
        if (firstBreach.service) {
          tally.afterService.set(firstBreach.service, (tally.afterService.get(firstBreach.service) ?? 0) + 1);
        }
        if (changes[changes.length - 1]!.outcome === "held") tally.recovered += 1;
      }
      if (neverJudged(iteration, invariant)) tally.unjudged += 1;
      tallies.set(invariant, tally);
    }
  }
  return [...tallies]
    .sort(([a], [b]) => compareCodePoints(a, b))
    .map(([invariant, tally]) => {
      const steps = [...tally.breached].sort((a, b) => a - b);
      return {
        invariant,
        runs: tally.runs,
        breached_runs: steps.length,
        first_breach_step: steps.length
          ? { min: steps[0]!, median: median(steps)!, max: steps[steps.length - 1]! }
          : null,
        ...(tally.afterService.size
          ? {
              first_breach_after_service: Object.fromEntries(
                [...tally.afterService].sort(([a], [b]) => compareCodePoints(a, b))
              )
            }
          : {}),
        recovered_runs: tally.recovered,
        unjudged_runs: tally.unjudged
      };
    });
}

export function refusedTransactions(runDoc: GuidedSimRunDocument): GuidedSimRefusal[] {
  const groups = new Map<string, { refusal: GuidedSimRefusal; actors: Set<string> }>();
  for (const iteration of runDoc.iterations) {
    for (const tx of iteration.tx_outcomes ?? []) {
      if (tx.ok === true || tx.expected_error === true) continue;
      const instruction = tx.instructions?.length ? tx.instructions.join(" + ") : (tx.label ?? "(unlabelled)");
      const error = tx.error_name ?? tx.error ?? "unknown error";
      const kind = tx.refusal?.kind;
      const account = tx.refusal?.account;
      const key = JSON.stringify([instruction, error, kind ?? null, account ?? null]);
      const group = groups.get(key) ?? {
        refusal: { instruction, error, ...(kind ? { kind } : {}), ...(account ? { account } : {}), count: 0, actors: [] },
        actors: new Set<string>()
      };
      group.refusal.count += 1;
      if (tx.actor) group.actors.add(tx.actor);
      groups.set(key, group);
    }
  }
  return [...groups.values()]
    .map(({ refusal, actors }) => ({ ...refusal, actors: [...actors].sort((a, b) => compareCodePoints(a, b)) }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        compareCodePoints(a.instruction, b.instruction) ||
        compareCodePoints(a.error, b.error) ||
        compareCodePoints(a.account ?? "", b.account ?? "")
    );
}

/**
 * Distinct error-severity invariants that actually fired across the sweep, read
 * from the recorded `invariant_fires`. Sorted for determinism. Lets the report
 * name the invariant that really fired (e.g. `lp_outflow_material`) instead of a
 * hardcoded guess; a sweep with no fires reports an empty list.
 */
export function firedInvariants(runDoc: GuidedSimRunDocument): string[] {
  const fires = new Set<string>();
  for (const iteration of runDoc.iterations) {
    for (const name of iteration.invariant_fires ?? []) {
      if (typeof name === "string" && name.trim().length > 0) fires.add(name.trim());
    }
  }
  return [...fires].sort((a, b) => compareCodePoints(a, b));
}

function synthesizeCampaignSummary(input: SynthesizeSummaryInput): CampaignSummaryJson {
  const { runs } = input;
  const completed = runs.filter((r) => r.status === "pass" || r.status === "fail").length;
  const passed = runs.filter((r) => r.status === "pass").length;
  const failed = runs.filter((r) => r.status === "fail").length;
  const setupErrors = runs.filter((r) => r.status === "error").length;
  const skipped = runs.filter((r) => r.status === "skipped").length;
  const failureRate = completed === 0 ? 0 : round6(failed / completed);

  // A marginal summary per declared axis. A single-axis sweep produces exactly
  // the one `{ [name]: … }` entry it did before.
  const parameterSummaries: Record<string, CampaignParameterSummary> = {};
  for (const axis of sweepAxes(input.sweep)) {
    const sampled = runs
      .map((r) => r.sampledParameters[axis.name])
      .filter((v): v is number => typeof v === "number");
    parameterSummaries[axis.name] = {
      distribution: "discrete",
      sampled_count: sampled.length,
      min: sampled.length ? Math.min(...sampled) : null,
      median: median(sampled),
      max: sampled.length ? Math.max(...sampled) : null,
      values: axis.values as JsonScalar[]
    };
  }

  const isLending = input.cartography.class === "lending.v1";
  const badDebts = runs.map((r) => r.badDebt).filter((v): v is number => v !== null);
  const liquidations = metricSeries(input.runDoc, "liquidations");
  // Only claim observations the guided sim actually recorded, so the report
  // never advertises a metric it did not measure (e.g. liquidations stays
  // null unless a flow recorded it).
  const observationsUsed = presentLendingObservations(input.runDoc);
  const lending = isLending
    ? {
        observations_used: observationsUsed,
        completed_runs_with_metrics: badDebts.length,
        total_bad_debt: { min: minOrNull(badDebts), median: median(badDebts), max: maxOrNull(badDebts) },
        total_liquidations: {
          min: minOrNull(liquidations),
          median: median(liquidations),
          max: maxOrNull(liquidations)
        },
        liquidity_stress: {
          min_tvl_observed: minOrNull(runs.map((r) => r.tvl).filter(isNum)),
          max_utilization_observed: maxOrNull(runs.map((r) => r.utilization).filter(isNum)),
          min_available_liquidity_observed: minOrNull(
            runs.map((r) => r.availableLiquidity).filter(isNum)
          )
        },
        liquidation_safety_failures: {
          failed_runs: failed,
          // Name the invariants that ACTUALLY fired (e.g. `lp_outflow_material`),
          // not a hardcoded guess — a flat-zero sweep reports none, never a
          // misleading "solvency" failure.
          invariant_names: firedInvariants(input.runDoc)
        }
      }
    : null;

  return {
    schema_version: "campaign-summary.v1",
    campaign: {
      campaign_id: input.campaignId,
      campaign_digest: input.campaignDigest,
      name: input.name,
      class: input.cartography.class,
      risk_objective: input.cartography.riskObjective,
      run_budget: runs.length,
      requested_runs: runs.length,
      seed_policy: input.seedPolicyDisplay,
      replay_retention: [] as RetentionLabel[],
      adapter: "guided-sim",
      output_dir: "."
    },
    artifacts: {
      runs_jsonl: RUNS_JSONL_FILE,
      parameters_csv: PARAMETERS_CSV_FILE,
      retention_manifest: RETENTION_MANIFEST_FILE,
      markdown_summary: MARKDOWN_SUMMARY_FILE,
      risk_surface: RISK_SURFACE_FILE
    },
    totals: {
      requested_runs: runs.length,
      completed_runs: completed,
      passed_runs: passed,
      invariant_failed_runs: failed,
      setup_errors: setupErrors,
      skipped_runs: skipped,
      invariant_failure_rate: failureRate
    },
    first_failure_ticks: { count: 0, min: null, median: null, max: null, distribution: {} },
    scenario_families: {
      guided_sim_sweep: {
        planned_runs: runs.length,
        completed_runs: completed,
        passed_runs: passed,
        invariant_failed_runs: failed,
        setup_errors: setupErrors,
        skipped_runs: skipped,
        first_failure_tick_min: null,
        total_bad_debt_max: maxOrNull(badDebts),
        max_utilization_observed: maxOrNull(runs.map((r) => r.utilization).filter(isNum)),
        min_tvl_observed: minOrNull(runs.map((r) => r.tvl).filter(isNum))
      }
    },
    parameters: parameterSummaries,
    lending,
    retention: { selected: [], warnings: [] },
    warnings: [],
    claim_boundary: CARTOGRAPHY_CLAIM_BOUNDARY,
    guided_sim_flows: exercisedFlows(input.runDoc),
    ...(input.simCrate !== undefined ? { guided_sim_crate: input.simCrate } : {}),
    ...(input.provenance !== undefined ? { guided_sim_provenance: input.provenance } : {}),
    ...withDefined("guided_sim_instructions", exercisedInstructions(input.runDoc)),
    ...withDefined("guided_sim_actors", exercisedActors(input.runDoc)),
    ...withDefined("guided_sim_any_price", input.anyPrice ?? undefined),
    ...withDefined("guided_sim_any_price_landed", input.anyPrice ? anyPriceLanded(input.runDoc, input.anyPrice) : undefined),
    ...refusalsField(refusedTransactions(input.runDoc)),
    ...withNonEmpty("guided_sim_skips", skippedActions(input.runDoc)),
    ...withNonEmpty("guided_sim_step_checks", stepChecks(input.runDoc)),
    ...withNonEmpty("guided_sim_stopped_after_breach", stoppedAfterBreach(input.runDoc)),
    ...withDefined(
      "guided_sim_value_outcomes",
      valueOutcomes({
        axes: input.surfaceAxes,
        ...valueOutcomeRuns(input.runDoc, input.checkedInvariants),
        planned: Math.max(declaredRuns(input.sweep), input.runDoc.iterations_requested ?? 0)
      })
    ),
    ...(input.runDoc.flows_per_iteration !== undefined
      ? { guided_sim_flows_per_iteration: input.runDoc.flows_per_iteration }
      : {}),
    execution_honesty: input.executionHonesty
  };
}

/** Write the three cartography artifacts to `outDir`. Returns the directory. */
export async function emitCartographyRoot(
  artifacts: CartographyArtifacts,
  outDir: string
): Promise<string> {
  await mkdir(outDir, { recursive: true });
  await writeFile(
    path.join(outDir, CAMPAIGN_SUMMARY_FILE),
    canonicalJson(artifacts.campaignSummary as unknown as Parameters<typeof canonicalJson>[0]),
    "utf8"
  );
  await writeFile(path.join(outDir, RISK_SURFACE_FILE), artifacts.riskSurfaceJson, "utf8");
  await writeFile(
    path.join(outDir, RETENTION_MANIFEST_FILE),
    canonicalJson(artifacts.retentionManifest as unknown as Parameters<typeof canonicalJson>[0]),
    "utf8"
  );
  return outDir;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isNum(value: number | null): value is number {
  return value !== null;
}

function minOrNull(values: number[]): number | null {
  return values.length ? Math.min(...values) : null;
}

function maxOrNull(values: number[]): number | null {
  return values.length ? Math.max(...values) : null;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? round6((sorted[mid - 1]! + sorted[mid]!) / 2) : sorted[mid]!;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type { GuidedSimRunDocument };

/** `{ [key]: value }`, or nothing when `value` is undefined: canonical JSON holds no undefined. */
function withDefined<T>(key: string, value: T | undefined): Record<string, T> {
  return value === undefined ? {} : { [key]: value };
}

function withNonEmpty<K extends string, T>(key: K, list: T[]): Partial<Record<K, T[]>> {
  return list.length > 0 ? ({ [key]: list } as Partial<Record<K, T[]>>) : {};
}

function refusalsField(refusals: GuidedSimRefusal[]): { guided_sim_refusals?: GuidedSimRefusal[] } {
  return refusals.length > 0 ? { guided_sim_refusals: refusals } : {};
}
