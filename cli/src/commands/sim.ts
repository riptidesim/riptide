// `riptide sim` — the guided-sim subcommands the Skill drives.
//
// Every subcommand takes `--json`: it then writes one command envelope to
// stdout (src/contract), and a build failure, a lint failure or a missing
// setup piece comes back as the error shape with a `next` action naming
// the repair. Without `--json` the human output is unchanged.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import chalk from "chalk";
import { Command, Option } from "commander";

import {
  errorEnvelope,
  oneLineMessage,
  renderEnvelope,
  resolveCommandIO,
  successEnvelope,
  type CommandError,
  type CommandIO,
  type ResolvedCommandIO
} from "../contract/index.js";
import {
  generateSim,
  SimGenerateError,
  type SimGenerateOptions,
  type SimGenerateResult,
  loadSimInputs
} from "../sim/generate.js";
import type { Family } from "../sim/floor-invariants.js";
import {
  lintSimManifest,
  renderSimManifestLintReport,
  type SimManifestFinding,
  type SimManifestLintReport
} from "../sim/manifest.js";
import type { SetupGapsReport } from "../sim/setup-gaps.js";
import { crateInvariants, generatedActingPersonas, generatedAdapter, generatedAnyPrice, staleGeneration } from "../sim/generated-from.js";
import { checkSweptValues } from "../sim/swept-values.js";
import { draftRecipe } from "../sim/draft-recipe.js";
import { refusedActionWarnings, renderRunSummary } from "../sim/run-summary.js";
import {
  cratePackageName,
  crateInputsSha256,
  crateLockSha256,
  crateSourcesSha256,
  posix,
  readRunProvenance,
  runPrograms,
  runSnapshots,
  changedRunFile,
  compiledSources,
  type RunFile,
  RUN_PROVENANCE_FILE,
  RUN_PROVENANCE_SCHEMA,
  type RunProvenance,
  simCargoEnv
} from "../sim/provenance.js";
import { claimRunFolder, describeUnfinished, releaseRunFolder, unfinishedRun, UNFINISHED_RUN_FILE, waitForRun } from "../sim/unfinished-run.js";
import { onInterrupt, signalExit, type Interrupt } from "../interrupt.js";
import { makeFolder, temporaryFolder, writeAllWhole, WriteFailure, writeWhole } from "../whole-files.js";
import { sha256Hex } from "../state-pack/json.js";
import {
  readMetricsFile,
  readSweepConfig,
  SweepConfigError,
  readCartographyConfig,
  formatSweepFlags,
  sweepAxes,
  buildCartographyArtifacts,
  emitCartographyRoot,
  type GuidedSimRunDocument,
  type SweepConfig
} from "../sim/cartography.js";
import {
  evaluateLifecycle,
  evaluatePersonasActed,
  evaluateSweepRead,
  evaluatePositiveControl,
  readLifecycleConfig,
  readPositiveControlConfig,
  type GateResult
} from "../sim/honesty-gates.js";

const dim = (value: string) => chalk.hex("#A8A8A8")(value);

/** Lines of runner or compiler output an error envelope carries for the repair. */
const LOG_TAIL_LINES = 40;
const DIAGNOSTIC_LINES = 200;

export type SimCommandDeps = CommandIO;

export interface JsonOption {
  json?: boolean;
}

export function createSimCommand(deps: SimCommandDeps = {}): Command {
  const command = new Command("sim").description(
    "Generate, refresh, and run guided Rust simulations"
  );

  command
    .command("generate")
    .description("Generate a project-owned Rust simulation crate")
    .requiredOption("--adapter <path-or-name>", "Adapter TOML to generate against")
    .option("--dir <path>", "Simulation crate directory", ".riptide/sim")
    .option(
      "--force-generated",
      "Overwrite user-owned flows.rs, invariants.rs, violations.rs, and services/* files too",
      false
    )
    .option("--json", "Emit the result as a command envelope", false)
    .action(async (options: SimGenerateOptions & JsonOption) => {
      process.exitCode = await runSimGenerate(options, deps);
    });

  command
    .command("refresh")
    .description("Regenerate typed IDL builders and account storage skeletons")
    .requiredOption("--adapter <path-or-name>", "Adapter TOML to refresh against")
    .option("--dir <path>", "Simulation crate directory", ".riptide/sim")
    .option("--json", "Emit the result as a command envelope", false)
    .action(async (options: SimGenerateOptions & JsonOption) => {
      process.exitCode = await runSimRefresh(options, deps);
    });

  command
    .command("draft-recipe")
    .description("Draft a [genesis] setup recipe from the adapter and the program's IDL, for the agent to finish")
    .requiredOption("--adapter <path-or-name>", "Adapter TOML to draft a recipe for")
    .option("--json", "Emit the result as a command envelope", false)
    .action(async (options: { adapter: string } & JsonOption) => {
      process.exitCode = await runSimDraftRecipe(options, deps);
    });

  command
    .command("run")
    .description("Run a generated guided simulation crate")
    .argument("[path]", "Simulation crate path", ".riptide/sim")
    .option("--iterations <n>", "Iterations to run")
    .option("--flows <n>", "Flow calls per iteration")
    .option("--seed <hex>", "Deterministic seed as hex")
    .option("--out <dir>", "Write guided-sim JSON artifacts to a directory")
    .addOption(
      new Option(
        "--firing-check",
        "Inject each invariant's declared violation on one seed and report whether it fired"
      ).conflicts(["out", "iterations"])
    )
    .option("--json", "Emit the result as a command envelope", false)
    .action(async (simPath: string, options: RunOptions) => {
      process.exitCode = await runSimRun(simPath, options, deps);
    });

  command
    .command("surface")
    .description(
      "Build cartography artifacts (campaign-summary + risk-surface + retention-manifest) from a guided-sim sweep so `riptide assess` renders a heatmap"
    )
    .argument(
      "[run-path]",
      "Guided-sim artifact directory or guided-sim-run.json",
      ".riptide/sim/artifacts/smoke"
    )
    .option("--sim <path>", "Simulation crate directory holding Riptide.toml (default: the crate the run's provenance names; must match it when given)")
    .option("--out <dir>", "Directory to write the cartography artifacts (default: the assess root that contains the run)")
    .option("--json", "Emit the result as a command envelope", false)
    .action(async (runPath: string, options: SurfaceOptions) => {
      process.exitCode = await runSimSurface(runPath, options, deps);
    });

  command
    .command("fork")
    .description("Fetch or reuse a guided-sim account snapshot cache")
    .requiredOption("--address <pubkey>", "Account address to snapshot")
    .option("--cluster <cluster-or-rpc>", "Cluster alias or custom RPC URL", "mainnet")
    .requiredOption("--out <path>", "Snapshot JSON output path")
    .option("--overwrite", "Refresh an existing snapshot instead of reusing it", false)
    .option("--json", "Emit the result as a command envelope", false)
    .action(async (options: ForkOptions) => {
      process.exitCode = await runSimFork(options, deps);
    });

  command
    .command("lint")
    .description("Validate a guided simulation Riptide.toml manifest")
    .argument("[path]", "Simulation crate directory or Riptide.toml path", ".riptide/sim")
    .option("--json", "Emit the result as a command envelope", false)
    .action(async (simPath: string, options: JsonOption) => {
      process.exitCode = await runSimLint(simPath, options, deps);
    });

  command
    .command("debug")
    .description("Run one seed with verbose labelled transaction logging")
    .argument("[path]", "Simulation crate path", ".riptide/sim")
    .requiredOption("--seed <hex>", "Deterministic seed as hex")
    .option(
      "--at <name=value>",
      "Sweep coordinate of the iteration to replay; repeat once per [sim.sweep] axis",
      (value: string, previous: string[]) => [...previous, value],
      [] as string[]
    )
    .option("--flows <n>", "Flow calls in the replayed iteration: the run's --flows (default 1)")
    .option("--json", "Emit the result as a command envelope", false)
    .action(async (simPath: string, options: SimDebugOptions) => {
      process.exitCode = await runSimDebug(simPath, options, deps);
    });

  return command;
}

/** A failure a `sim` subcommand reports with a stable code; its message is the human message. */
class SimCommandError extends Error {
  readonly code: string;
  readonly next: string;
  constructor(message: string, code: string, next: string) {
    super(message);
    this.name = "SimCommandError";
    this.code = code;
    this.next = next;
  }
}

function commandFailure(command: string, err: unknown, fallback: Omit<CommandError, "message">): CommandError {
  if (err instanceof WriteFailure) {
    const name = command.replace(" ", "_");
    return { code: `${name}_write_failed`, message: err.message, next: `${err.next}, then rerun \`riptide ${command}\`` };
  }
  if (err instanceof SimCommandError || err instanceof SimGenerateError || err instanceof SweepConfigError) {
    return { code: err.code, message: oneLineMessage(err.message), next: err.next };
  }
  return { ...fallback, message: oneLineMessage(errMessage(err)) };
}

/** Report a caught failure as a `--json` error envelope or a red human line; always exit 2. */
function reportCaughtFailure(
  command: string,
  err: unknown,
  fallback: Omit<CommandError, "message">,
  json: boolean | undefined,
  { stdout, stderr }: Pick<ResolvedCommandIO, "stdout" | "stderr">,
  humanPrefix = "riptide sim"
): number {
  if (json) {
    stdout(renderEnvelope(errorEnvelope(command, commandFailure(command, err, fallback))));
  } else {
    stderr(chalk.red(`${humanPrefix}: ${errMessage(err)}\n`));
    if (err instanceof WriteFailure) stderr(`  next: ${err.next}, then rerun\n`);
  }
  return 2;
}

export async function runSimGenerate(
  options: SimGenerateOptions & JsonOption,
  deps: SimCommandDeps = {}
): Promise<number> {
  const { stdout, stderr, cwd } = resolveCommandIO(deps);
  const { json, ...generateOptions } = options;
  try {
    const result = await generateSim(cwd, {
      ...generateOptions,
      writeSummary: json ? () => {} : stderr
    });
    if (json) {
      const data = generateResultJson(result);
      const gaps = result.setupGaps;
      if (gaps?.genesis === "gaps" && gaps.flows_rs === "generated") {
        stdout(renderEnvelope(errorEnvelope("sim generate", setupGapsFailure(gaps, result, cwd), data)));
        return 2;
      }
      stdout(renderEnvelope(successEnvelope("sim generate", data)));
      return 0;
    }
    stderr(chalk.bold(`riptide sim: generated guided Rust simulation at ${chalk.cyan(result.dir)}\n`));
    stderr(dim(`  adapter ${result.adapterPath}\n`));
    stderr(dim(`  idl ${result.idlPath}\n`));
    stderr(dim(`  manifest ${result.manifestPath}\n`));
    stderr(dim(`  bootstrap ${result.bootstrapManifestPath}\n`));
    for (const unchecked of result.uncheckedInvariants) {
      stderr(chalk.yellow(`  warning: ${unchecked.reason}\n`));
    }
    for (const warning of result.warnings) {
      stderr(chalk.yellow(`  warning: ${warning}\n`));
    }
    return 0;
  } catch (err) {
    return reportCaughtFailure(
      "sim generate",
      err,
      generateFallback("sim_generate_failed"),
      json,
      { stdout, stderr }
    );
  }
}

export async function runSimDraftRecipe(
  options: { adapter: string } & JsonOption,
  deps: SimCommandDeps = {}
): Promise<number> {
  const { stdout, stderr, cwd } = resolveCommandIO(deps);
  try {
    const { resolved, idl } = await loadSimInputs(cwd, options.adapter);
    const draft = draftRecipe(resolved.adapter, idl);
    const adapter = path.relative(cwd, resolved.path) || resolved.path;
    const next = `fill every \`<decide: ...>\` in the recipe, append it to ${adapter} with \`format = 2\` at the top and [state_mapping] spelled [state], then run \`riptide sim generate --adapter ${adapter} --json\``;
    if (options.json) {
      stdout(
        renderEnvelope(
          successEnvelope("sim draft-recipe", {
            adapter,
            has_recipe: resolved.adapter.genesis !== undefined,
            recipe: draft.toml,
            decisions: draft.decisions,
            next
          })
        )
      );
      return 0;
    }
    stdout(`# Draft [genesis] recipe for ${adapter}. Decide before generating:\n`);
    for (const decision of draft.decisions) stdout(`#   - ${decision}\n`);
    stdout(`\n${draft.toml}`);
    stderr(`next: ${next}\n`);
    return 0;
  } catch (err) {
    return reportCaughtFailure("sim draft-recipe", err, generateFallback("sim_draft_recipe_failed"), options.json, { stdout, stderr });
  }
}

export async function runSimRefresh(
  options: SimGenerateOptions & JsonOption,
  deps: SimCommandDeps = {}
): Promise<number> {
  const { stdout, stderr, cwd } = resolveCommandIO(deps);
  const { json, ...generateOptions } = options;
  try {
    const result = await generateSim(cwd, {
      ...generateOptions,
      regenTypesOnly: true,
      writeSummary: json ? () => {} : stderr
    });
    if (json) {
      stdout(
        renderEnvelope(
          successEnvelope("sim refresh", {
            dir: result.dir,
            adapter: result.adapterPath,
            idl: result.idlPath
          })
        )
      );
      return 0;
    }
    stderr(chalk.bold(`riptide sim: refreshed generated Rust files in ${chalk.cyan(result.dir)}\n`));
    return 0;
  } catch (err) {
    return reportCaughtFailure(
      "sim refresh",
      err,
      generateFallback("sim_refresh_failed"),
      json,
      { stdout, stderr }
    );
  }
}

export interface SimGenerateResultJson {
  dir: string;
  adapter: string;
  idl: string;
  cargo_manifest: string;
  sim_manifest: string;
  setup_gaps_report: string | null;
  setup_gaps: SetupGapsReport | null;
  floor_invariants: {
    family: Family;
    invariants: Array<{ id: string; wired: boolean; expr: string }>;
  };
  unchecked_invariants: Array<{ invariant: string; reason: string }>;
  warnings: string[];
}

function generateResultJson(result: SimGenerateResult): SimGenerateResultJson {
  return {
    dir: result.dir,
    adapter: result.adapterPath,
    idl: result.idlPath,
    cargo_manifest: result.manifestPath,
    sim_manifest: result.bootstrapManifestPath,
    setup_gaps_report: result.setupGapsPath ?? null,
    setup_gaps: result.setupGaps ?? null,
    floor_invariants: {
      family: result.floorInvariants.family,
      invariants: result.floorInvariants.floors
    },
    unchecked_invariants: result.uncheckedInvariants,
    warnings: result.warnings
  };
}

function setupGapsFailure(
  report: SetupGapsReport,
  result: SimGenerateResult,
  cwd: string
): CommandError {
  const count = report.gaps.length;
  const files = [...new Set(report.gaps.map((gap) => gap.file))];
  const simDir = path.relative(cwd, result.dir) || ".";
  return {
    code: "sim_setup_gaps",
    message: `tick-0 genesis has ${count} unresolved seam${count === 1 ? "" : "s"}: ${report.gaps
      .map((gap) => gap.seam)
      .join(", ")}`,
    next: `author the unresolved seams listed in data.setup_gaps.gaps in ${files
      .map((file) => path.join(simDir, file))
      .join(", ")}, then run \`riptide sim run ${simDir} --json\``
  };
}

function generateFallback(code: string): Omit<CommandError, "message"> {
  return {
    code,
    next: "check that the adapter, its IDL and the sim directory are readable and writable, then rerun"
  };
}

export async function runSimRun(
  simPath: string,
  options: RunOptions,
  deps: SimCommandDeps = {}
): Promise<number> {
  return runCargoSim("sim run", simPath, options, resolveCommandIO(deps));
}

export async function runSimDebug(
  simPath: string,
  options: SimDebugOptions,
  deps: SimCommandDeps = {}
): Promise<number> {
  return runCargoSim(
    "sim debug",
    simPath,
    { ...options, iterations: "1", debug: true },
    resolveCommandIO(deps)
  );
}

export async function runSimLint(
  simPath: string,
  options: JsonOption = {},
  deps: SimCommandDeps = {}
): Promise<number> {
  const { stdout, cwd } = resolveCommandIO(deps);
  const report = await lintSimManifest(simPath, cwd);
  if (options.json) {
    const data = lintReportJson(report);
    stdout(
      renderEnvelope(
        report.exitCode === 2
          ? errorEnvelope("sim lint", lintFailure(report, simPath), data)
          : successEnvelope("sim lint", data)
      )
    );
    return report.exitCode;
  }
  stdout(renderSimManifestLintReport(report));
  return report.exitCode;
}

export interface SimLintReportJson {
  manifest_path: string;
  verdict: "pass" | "warn" | "fail";
  exit_code: number;
  findings: SimManifestFinding[];
}

function lintReportJson(report: SimManifestLintReport): SimLintReportJson {
  return {
    manifest_path: report.manifestPath,
    verdict: report.exitCode === 0 ? "pass" : report.exitCode === 1 ? "warn" : "fail",
    exit_code: report.exitCode,
    findings: report.findings
  };
}

function lintFailure(report: SimManifestLintReport, simPath: string): CommandError {
  const failed = report.findings.filter((finding) => finding.level === "fail");
  const message = `${failed.length} sim manifest check${failed.length === 1 ? "" : "s"} failed: ${failed
    .map((finding) => `${finding.code} at ${finding.path}`)
    .join(", ")}`;
  if (failed.some((finding) => finding.code === "manifest-missing")) {
    return {
      code: "sim_lint_manifest_missing",
      message,
      next: `generate the sim crate with \`riptide sim generate --adapter <adapter> --dir ${simPath} --json\`, which writes its Riptide.toml`
    };
  }
  const first = failed.find((finding) => finding.hint) ?? failed[0];
  return {
    code: "sim_lint_failed",
    message,
    next: first?.hint
      ? `${first.path}: ${first.hint}`
      : `fix ${first?.path ?? "Riptide.toml"} (${first?.message ?? "see data.findings"}), then rerun \`riptide sim lint ${simPath} --json\``
  };
}

export interface RunOptions extends JsonOption {
  iterations?: string;
  flows?: string;
  seed?: string;
  debug?: boolean;
  out?: string;
  firingCheck?: boolean;
  at?: string[];
}

export interface SimDebugOptions extends JsonOption {
  seed: string;
  /** `name=value` per swept axis: the coordinate the seed ran at. */
  at?: string[];
  /** Flow calls in the replayed iteration; the run's `--flows`. */
  flows?: string;
}

export interface ForkOptions extends JsonOption {
  address: string;
  cluster: string;
  out: string;
  overwrite?: boolean;
}

export interface SurfaceOptions extends JsonOption {
  sim?: string;
  out?: string;
}

export async function runSimSurface(
  runPath: string,
  options: SurfaceOptions,
  deps: SimCommandDeps = {}
): Promise<number> {
  const { stdout, stderr, cwd: baseCwd } = resolveCommandIO(deps);
  try {
    const resolvedRun = path.resolve(baseCwd, runPath);
    const runFile = resolvedRun.endsWith(".json")
      ? resolvedRun
      : path.join(resolvedRun, "guided-sim-run.json");
    const runDir = path.dirname(runFile);
    const runArg = path.relative(baseCwd, runDir) || ".";
    const provenance = await readRunProvenance(runDir);
    const provenCrate = provenance ? path.resolve(runDir, provenance.crate) : null;
    const simDir = options.sim ? path.resolve(baseCwd, options.sim) : (provenCrate ?? path.resolve(baseCwd, ".riptide/sim"));
    const simArg = path.relative(baseCwd, simDir) || ".";
    const rerunSweep = `rerun the sweep with \`riptide sim run ${simArg} --out ${runArg} --json\`, then rerun sim surface`;
    if (!existsSync(runFile)) {
      const unfinished = unfinishedRun(runDir);
      throw new SimCommandError(
        `guided-sim run artifact not found at ${runFile}` + (unfinished ? `: the run there ${describeUnfinished(unfinished)}` : ""),
        "sim_surface_run_not_found",
        unfinished?.state === "running"
          ? waitForRun(runArg, "rerun sim surface")
          : `run the sweep first: \`riptide sim run ${simArg} --out ${runPath} --json\``
      );
    }
    let runDoc: GuidedSimRunDocument;
    let runBytes: Buffer;
    try {
      runBytes = await readFile(runFile);
      runDoc = JSON.parse(runBytes.toString("utf8")) as GuidedSimRunDocument;
    } catch (err) {
      throw new SimCommandError(
        errMessage(err),
        "sim_surface_run_malformed",
        `rerun the sweep to rewrite ${runFile}: \`riptide sim run ${simArg} --out ${runPath} --json\``
      );
    }

    // The surface is attributed to the crate the run came from, never to a
    // crate named on the command line, and only while that crate is unchanged.
    if (!provenance || !provenCrate) {
      throw new SimCommandError(
        `${runFile} has no ${RUN_PROVENANCE_FILE} beside it, so nothing says which sim crate produced it`,
        "sim_surface_run_unverified",
        rerunSweep
      );
    }
    if (sha256Hex(runBytes) !== provenance.run_sha256) {
      throw new SimCommandError(
        `${runFile} changed after the run wrote it: its sha256 no longer matches ${RUN_PROVENANCE_FILE}`,
        "sim_surface_run_unverified",
        rerunSweep
      );
    }
    if (options.sim && (await realPath(simDir)) !== (await realPath(provenCrate))) {
      throw new SimCommandError(
        `the run came from the sim crate at ${provenCrate}, not --sim ${simDir}`,
        "sim_surface_crate_mismatch",
        `drop --sim, or run the sweep of ${simArg} itself: \`riptide sim run ${simArg} --out <its own run dir> --json\``
      );
    }

    const manifestPath = path.join(simDir, "Riptide.toml");
    const sweep = await readSweepConfig(manifestPath);
    if (!sweep) {
      throw new SimCommandError(
        `no [sim.sweep] block in ${manifestPath}; declare a parameter sweep to build a risk surface`,
        "sim_surface_sweep_missing",
        `declare a [sim.sweep] block (name, values, seeds_per_value) in ${manifestPath}, rerun \`riptide sim run ${simArg} --out ${runPath} --json\`, then rerun sim surface`
      );
    }
    const cartography =
      (await readCartographyConfig(manifestPath)) ??
      ({ class: "generic", riskObjective: sweep.name } as const);
    // The axes the run swept, when the runtime recorded them, are the manifest's.
    const declaredAxes = sweepAxes(sweep).map((axis) => axis.name);
    const ranAxes = (runDoc as { sweep_axes?: unknown }).sweep_axes;
    if (Array.isArray(ranAxes) && JSON.stringify(ranAxes) !== JSON.stringify(declaredAxes)) {
      throw new SimCommandError(
        `${runFile} swept ${ranAxes.length > 0 ? ranAxes.map((axis) => `\`${String(axis)}\``).join(", ") : "nothing"}, ` +
          `but ${manifestPath} declares ${declaredAxes.map((axis) => `\`${axis}\``).join(", ")}, so the surface would place its runs on axes they did not vary`,
        "sim_surface_axes_mismatch",
        rerunSweep
      );
    }

    const positiveControl = await readPositiveControlConfig(manifestPath, sweep.name);
    const lifecycle = await readLifecycleConfig(manifestPath);
    // After the sweep checks: a sweep that no longer reads is the first thing to fix.
    if ((await crateInputsSha256(simDir)) !== provenance.inputs_sha256) {
      throw new SimCommandError(
        `the sim crate at ${simDir} changed after this run, so the run no longer reflects it`,
        "sim_surface_run_stale",
        rerunSweep
      );
    }
    const programs = runPrograms(runDoc);
    const snapshots = runSnapshots(runDoc);
    if (programs === null || snapshots === null) {
      throw new SimCommandError(
        `${runFile} was written by a riptide-sim runtime that does not record the programs and account snapshots it loads, so nothing says the run still matches them`,
        "sim_surface_run_unverified",
        `update the crate's riptide-sim dependency to this CLI's version, then ${rerunSweep}`
      );
    }
    const changedSource = await changedRunFile(simDir, provenance.compiled);
    if (changedSource) {
      throw new SimCommandError(
        `${changedSource} changed after this run's sim was compiled from it, so the run no longer reflects it`,
        "sim_surface_run_stale",
        rerunSweep
      );
    }
    const changed = await changedRunFile(simDir, [...(programs ?? []), ...(snapshots ?? [])]);
    if (changed) {
      throw new SimCommandError(
        `${changed} changed after this run loaded it, so the run no longer reflects what a rerun would load`,
        "sim_surface_run_stale",
        rerunSweep
      );
    }

    const outDir = options.out ? path.resolve(baseCwd, options.out) : path.dirname(simDir);
    const artifacts = buildCartographyArtifacts({
      runDoc,
      sweep,
      cartography,
      positiveControl,
      lifecycle,
      actingPersonas: await generatedActingPersonas(simDir),
      checkedInvariants: await crateInvariants(simDir),
      anyPrice: await generatedAnyPrice(simDir),
      simCrate: path.relative(outDir, simDir).split(path.sep).join("/") || ".",
      provenance: {
        schema_version: RUN_PROVENANCE_SCHEMA,
        inputs_sha256: provenance.inputs_sha256,
        run_sha256: provenance.run_sha256,
        programs,
        snapshots,
        compiled: provenance.compiled
      }
    });
    await emitCartographyRoot(artifacts, outDir);

    const honesty = artifacts.campaignSummary.execution_honesty;
    if (options.json) {
      stdout(
        renderEnvelope(
          successEnvelope("sim surface", {
            out_dir: outDir,
            campaign_id: artifacts.campaignId,
            files: ["campaign-summary.json", "risk-surface.json", "retention-manifest.json"],
            execution_honesty: honesty ?? null
          })
        )
      );
      return 0;
    }

    stderr(
      chalk.bold(`riptide sim surface: wrote cartography artifacts to ${chalk.cyan(outDir)}\n`)
    );
    stderr(dim(`  campaign-summary.json (id ${artifacts.campaignId})\n`));
    stderr(dim(`  risk-surface.json\n`));
    stderr(dim(`  retention-manifest.json\n`));

    // Surface the execution-honesty gate status; a failed gate blocks at
    // `riptide assess` (emit) time, so flag it loudly here too.
    if (honesty) {
      const blocked = honesty.status === "blocked";
      stderr(
        (blocked ? chalk.red : chalk.green)(
          `  execution-honesty gates: ${honesty.status}\n`
        )
      );
      for (const gate of honesty.gates) {
        const mark = gate.status === "fail" ? chalk.red("✗") : gate.status === "warn" ? chalk.yellow("!") : dim("✓");
        stderr(`    ${mark} ${gate.id}: ${gate.detail}\n`);
      }
      if (blocked) {
        stderr(
          chalk.red(`  riptide assess will block this surface until the failing gate(s) pass\n`)
        );
      }
    }

    stderr(dim(`  next: riptide assess ${path.relative(baseCwd, outDir) || "."}\n`));
    return 0;
  } catch (err) {
    return reportCaughtFailure(
      "sim surface",
      err,
      {
        code: "sim_surface_failed",
        next: "check that the sim crate's Riptide.toml parses and the output directory is writable, then rerun"
      },
      options.json,
      { stdout, stderr },
      "riptide sim surface"
    );
  }
}

interface CargoOutcome {
  code: number;
  /** The child's stdout and stderr, captured only in `--json` mode. */
  log: string;
  /** The signal that stopped it, when an interrupt did: nothing is reported for it. */
  interrupted?: NodeJS.Signals;
  /** The signal that ended it, when this command sent none. */
  killedBy?: NodeJS.Signals;
}

const INSTALL_RUST = "install the Rust toolchain so `cargo` and `rustc` run (see `riptide readiness . --json`), then rerun";

/** What a failed build says to do: only compiler errors are repaired in the crate. */
function buildFailure(build: CargoOutcome, command: string, simPath: string, crate: string): { error: CommandError; code: number } {
  const rerun = `rerun \`riptide ${command} ${simPath} --json\``;
  const toolchain = /^error: .*(?:rustup could not choose a version|toolchain '.*' is not installed|could not execute process `?'?rustc\b).*$/m.exec(build.log);
  if (toolchain) {
    return { error: { code: "sim_cargo_unavailable", message: `cargo has no working Rust toolchain: ${toolchain[0].slice("error: ".length)}`, next: INSTALL_RUST }, code: 2 };
  }
  const killed = build.killedBy ?? /\(signal: \d+, (SIG[A-Z]+)/.exec(build.log)?.[1];
  if (killed) {
    return {
      error: {
        code: "sim_build_failed",
        message: `building the sim crate at ${crate} was killed by ${killed}`,
        next: `the system may have run out of memory: free some, or build one file at a time with CARGO_BUILD_JOBS=1, then ${rerun}`
      },
      code: build.code
    };
  }
  return {
    error: {
      code: "sim_build_failed",
      message: `the sim crate at ${crate} failed to build (cargo exit ${build.code})`,
      next: `fix the compiler errors in data.diagnostics (the authored code lives in ${path.join(simPath, "src")}), then ${rerun}`
    },
    code: build.code
  };
}

/**
 * Build the sim crate, then run it. The build is its own step so a compile
 * error is told apart from a failing run. Injected streams cannot be handed
 * to a child as file descriptors, so the child's output is piped through
 * them; in `--json` mode it is captured instead, keeping stdout for the
 * envelope; otherwise it inherits the terminal.
 */
async function runCargoSim(
  command: "sim run" | "sim debug",
  simPath: string,
  options: RunOptions,
  io: ResolvedCommandIO
): Promise<number> {
  const session: Session = { signal: null, children: new Set(), log: "", building: false, runDir: null, took: false, published: false, ended: "ended without writing its result" };
  let work: string | null = null;
  const settle = (ended: string) => {
    if (session.runDir) releaseRunFolder(session.runDir, ended);
    session.runDir = null;
    if (work) rmSync(work, { recursive: true, force: true });
  };
  const stopListening = onInterrupt(session, (signal) => {
    const left = session.took ? "holds no result" : "is as it was";
    settle(`was stopped by ${signal}`);
    io.stderr(
      session.published
        ? `riptide ${command}: stopped by ${signal} after the run finished, so it reports nothing, but ${options.out} holds the result\n` +
            "  next: rerun the command for its report, or go on with that result\n"
        : `riptide ${command}: stopped by ${signal} ${progress(session)}, so it reports nothing${options.out ? ` and ${options.out} ${left}` : ""}\n` +
            "  next: rerun the command; if one iteration never ends, look for a loop with no bound in the flows and services it runs\n"
    );
  });
  try {
    // The sim writes its document to a folder of its own, removed once the run
    // is reported; the command puts the result in --out. So a sim that outlives
    // a killed command writes nowhere another run writes, and --out never holds
    // a document this command did not see finished. The folder sits in the
    // crate's target folder, beside the build, not in a shared /tmp.
    // sim debug gets one too, so the runner never writes a [sim.metrics] file
    // from a replay, over a run that file names.
    if (options.firingCheck !== true && existsSync(path.resolve(io.cwd, simPath, "Cargo.toml"))) {
      work = workFolder(path.resolve(io.cwd, simPath, "target"), options.out ? path.resolve(io.cwd, options.out) : null);
    }
    return await runCargoSimIn(command, simPath, options, io, work, session);
  } catch (error) {
    session.ended = "ended with an error before it wrote its result";
    return reportCaughtFailure(
      command,
      error,
      {
        code: `${command.replace(" ", "_")}_unexpected_error`,
        next: `check that the files of ${simPath} are readable, then rerun \`riptide ${command} ${simPath} --json\``
      },
      options.json,
      io,
      `riptide ${command}`
    );
  } finally {
    stopListening();
    // Stopped, the command returns as soon as cargo has, before the interrupt's own clean-up.
    settle(session.signal ? `was stopped by ${session.signal}` : session.ended);
  }
}

/** One command's cargo processes, and what an interrupt or a crash needs to say about them. */
interface Session extends Interrupt {
  /** What the cargo process running now has printed. */
  log: string;
  building: boolean;
  /** The `--out` folder this run has taken and not yet settled. */
  runDir: string | null;
  /** Whether this run ever took `--out`, and so removed the result that was there. */
  took: boolean;
  /** Whether the run's result is in `--out`. */
  published: boolean;
  /** How the run ended, for a folder it leaves without a result. */
  ended: string;
}

/** Where a run that was cut short had got to; the runner names each iteration as it starts it. */
function progress(session: Session): string {
  if (session.building) return "while the sim crate was being built";
  const last = [...session.log.matchAll(/^riptide sim iteration=(\d+) seed=([0-9a-f]+)/gm)].at(-1);
  return last ? `during iteration ${last[1]} (seed ${last[2]})` : "before its first iteration";
}

/** In `target`, or when that cannot be written, as in a read-only crate that cargo builds elsewhere, inside `--out`. */
function workFolder(target: string, out: string | null): string {
  try {
    makeFolder(target);
    return temporaryFolder(target, "riptide-run-");
  } catch (error) {
    if (out !== null) return workFolder(out, null);
    throw error instanceof WriteFailure ? error : new WriteFailure(path.join(target, "riptide-run"), error);
  }
}

/** Put what the run wrote to `work` in the `--out` folder it took, with its provenance if it has one, and give the folder up. */
function publishRun(session: Session, work: string, provenance: string | null): void {
  const runDir = session.runDir!;
  const files: Array<[string, string | Buffer]> = [];
  for (const name of ["failing-seed.txt", "guided-sim-run.json"]) {
    const file = path.join(work, name);
    if (existsSync(file)) files.push([path.join(runDir, name), readFileSync(file)]);
  }
  if (provenance) files.push([path.join(runDir, RUN_PROVENANCE_FILE), provenance]);
  writeAllWhole(files);
  releaseRunFolder(runDir, null);
  session.runDir = null;
  session.published = true;
}

/** Whether the folder holds a whole run document. */
function hasRunDocument(runDir: string): boolean {
  try {
    JSON.parse(readFileSync(path.join(runDir, "guided-sim-run.json"), "utf8"));
    return true;
  } catch {
    return false;
  }
}

async function runCargoSimIn(
  command: "sim run" | "sim debug",
  simPath: string,
  options: RunOptions,
  io: ResolvedCommandIO,
  work: string | null,
  session: Session
): Promise<number> {
  const { stdout, stderr } = io;
  const json = options.json === true;
  const cwd = path.resolve(io.cwd, simPath);
  const fail = (error: CommandError, code: number, data?: unknown): number => {
    stdout(renderEnvelope(errorEnvelope(command, error, data)));
    return code;
  };

  if (!existsSync(path.join(cwd, "Cargo.toml"))) {
    const message = `no sim crate at ${cwd} (Cargo.toml not found)`;
    if (json) {
      return fail(
        {
          code: "sim_crate_not_found",
          message,
          next: `generate the sim crate with \`riptide sim generate --adapter <adapter> --dir ${simPath} --json\``
        },
        2
      );
    }
    stderr(chalk.red(`riptide sim: ${message}\n`));
    return 2;
  }

  const stale = await staleGeneration(cwd, simPath, io.cwd);
  if (stale) {
    if (json) return fail(stale, 2);
    stderr(chalk.red(`riptide sim: ${stale.message}\n`));
    stderr(`  next: ${stale.next}\n`);
    return 2;
  }

  const firingCheck = options.firingCheck === true;
  // --locked: the build already resolved Cargo.lock, and the run's
  // provenance hashes it, so the run must not re-resolve it.
  const args = ["run", "--release", "--quiet", "--locked", "--"];
  if (firingCheck) args.push("--firing-check");
  if (options.iterations) args.push("--iterations", options.iterations);
  if (options.flows) args.push("--flows", options.flows);
  if (options.seed) args.push("--seed", options.seed);
  if (options.debug) args.push("--debug");
  if (work) args.push("--out", work);

  // A sweep iteration is a seed at a coordinate: a debug replay of a sweep
  // runs its one seed as a one-value sweep at the coordinate `--at` names, so
  // the flows read the same `sweep_value` they read in the run.
  // The crate's sources as the run will see them, taken before anything reads
  // Riptide.toml: an edit after this, during the build or the run, means the
  // run's arguments and its provenance could describe different crates.
  const provenanceDir = command === "sim run" && !firingCheck && options.out ? path.resolve(io.cwd, options.out) : null;
  const sourcesAtStart = provenanceDir ? await crateSourcesSha256(cwd) : null;
  let lockAfterBuild: string | null = null;
  let compiledAfterBuild: Awaited<ReturnType<typeof compiledSources>> | null = null;
  let declaredSweep: SweepConfig | null;
  try {
    declaredSweep = await readSweepConfig(path.join(cwd, "Riptide.toml"));
  } catch (err) {
    if (!(err instanceof SweepConfigError)) throw err;
    if (json) return fail({ code: err.code, message: oneLineMessage(err.message), next: err.next }, 2);
    stderr(chalk.red(`riptide sim: ${err.message}\n`));
    return 2;
  }
  const recipe = declaredSweep && !options.debug && !firingCheck ? await generatedAdapter(cwd) : null;
  // Before the build, a warning; the sweep_read gate judges what the run did.
  const swept = recipe?.adapter.genesis ? checkSweptValues(recipe.adapter.genesis, declaredSweep!) : undefined;
  if (!json) {
    for (const value of swept?.constant ?? []) {
      const alone = swept!.unvaried.includes(value.axis)
        ? "nothing else the recipe sets varies with it, so unless a flow reads the axis with sweep_value the sweep_read gate fails"
        : "other recipe values vary with it";
      stderr(
        chalk.yellow(
          `  warning: the recipe's ${value.where} is ${value.value} at every ${value.axis} coordinate (scale ${value.scale}); ${alone}\n`
        )
      );
    }
  }
  if (options.debug) {
    const declared = declaredSweep;
    const coordinate = resolveReplayCoordinate(declared, options.at ?? []);
    if ("error" in coordinate) return fail(coordinate.error, 2);
    for (const [name, value] of coordinate.axes) args.push("--sweep", `${name}=${value}`);
    if (coordinate.axes.length > 0) args.push("--seeds-per-value", "1");
  }

  // Manifest-primary parameter sweep: if Riptide.toml declares [sim.sweep],
  // forward it to the runner.
  const sweep =
    options.debug || firingCheck ? null : declaredSweep;
  if (sweep) {
    for (const flag of formatSweepFlags(sweep)) args.push("--sweep", flag);
    args.push("--seeds-per-value", String(sweep.seedsPerValue));
    if (!json) stderr(dim(`  sweep ${describeSweep(sweep)}\n`));
  }

  if (provenanceDir) {
    const holder = claimRunFolder(provenanceDir);
    if (holder) {
      const error = {
        code: "sim_run_out_busy",
        message: `another run ${describeUnfinished(holder)} and writes its result to ${options.out}`,
        next: `wait for it, or give this run a folder of its own with --out; if no such run exists, delete ${path.join(options.out!, UNFINISHED_RUN_FILE)}`
      };
      if (json) return fail(error, 2, { crate: cwd });
      stderr(chalk.red(`riptide sim: ${error.message}\n`) + `  next: ${error.next}\n`);
      return 2;
    }
    session.runDir = provenanceDir;
    session.took = true;
  }
  if (options.out) {
    await writeGuidedSimRerunScript(simPath, options, io.cwd);
  }
  // A run writes provenance beside its artifact; the old run and its
  // provenance go first, so a run that writes nothing leaves nothing to
  // attribute to this crate.
  if (provenanceDir) {
    await rm(path.join(provenanceDir, RUN_PROVENANCE_FILE), { force: true });
    await rm(path.join(provenanceDir, "guided-sim-run.json"), { force: true });
    await rm(path.join(provenanceDir, "failing-seed.txt"), { force: true });
  }

  const cargo = (cargoArgs: string[], human: "show" | "show-and-record" = "show") =>
    spawnCargo(cargoArgs, cwd, io, json ? "capture" : human, session);
  let build: CargoOutcome;
  let run: CargoOutcome;
  try {
    session.building = true;
    build = await cargo(["build", "--release", "--quiet"]);
    session.building = false;
    if (build.interrupted) return signalExit(build.interrupted);
    if (build.code !== 0) {
      session.ended = "ended when its sim crate failed to build";
      const { error, code } = buildFailure(build, command, simPath, cwd);
      if (json) return fail(error, code, { crate: cwd, diagnostics: headLines(build.log, DIAGNOSTIC_LINES) });
      if (build.killedBy) stderr(chalk.red(`riptide sim: ${error.message}\n`) + `  next: ${error.next}\n`);
      return code;
    }
    // The run is --locked: the lockfile the build resolved is the one it must end with.
    if (provenanceDir) {
      lockAfterBuild = await crateLockSha256(cwd);
      compiledAfterBuild = await compiledSources(cwd);
    }
    run = await cargo(args, "show-and-record");
    if (run.interrupted) return signalExit(run.interrupted);
  } catch (err) {
    session.ended = "ended because cargo could not be started";
    const message = `failed to start cargo: ${errMessage(err)}`;
    if (json) return fail({ code: "sim_cargo_unavailable", message, next: INSTALL_RUST }, 2);
    stderr(chalk.red(`riptide sim: ${message}\n`) + `  next: ${INSTALL_RUST}\n`);
    return 2;
  }
  if (run.killedBy) {
    session.ended = `was killed by ${run.killedBy}`;
    const error = {
      code: "sim_runner_killed",
      message: `the simulation was killed by ${run.killedBy} ${progress(session)}, so it wrote no result`,
      next:
        run.killedBy === "SIGKILL"
          ? `the system may have run out of memory: free some, or run fewer iterations, then rerun \`riptide ${command} ${simPath} --json\``
          : `it crashed where Rust cannot report a panic, such as a stack overflow: look for unbounded recursion in the flows that iteration ran, then rerun \`riptide ${command} ${simPath} --json\``
    };
    if (json) return fail(error, run.code, { crate: cwd, log_tail: tailLines(run.log, LOG_TAIL_LINES) });
    stderr(chalk.red(`riptide sim: ${error.message}\n`) + `  next: ${error.next}\n`);
    return run.code;
  }
  if (provenanceDir && run.code === 0 && !hasRunDocument(work!)) {
    const error = {
      code: "sim_run_result_missing",
      message: `the sim exited as if it had finished, but wrote no complete ${path.join(options.out!, "guided-sim-run.json")}`,
      next: `check that the crate's main.rs still ends in the riptide-sim runner and that nothing else writes to ${options.out}, then rerun \`riptide sim run ${simPath} --out ${options.out} --json\``
    };
    if (json) return fail(error, 2, { crate: cwd, log_tail: tailLines(run.log, LOG_TAIL_LINES) });
    stderr(chalk.red(`riptide sim: ${error.message}\n`) + `  next: ${error.next}\n`);
    return 2;
  }

  // A sweep keeps going past an iteration that errors, so the runner exits 0
  // even when no iteration completed: an errored iteration is a broken sim,
  // not a point on the surface. One stopped by an invariant it broke is not
  // errored: that breach is the evidence the run exists to find.
  const breached = work ? await breachedIterations(work) : new Set<number>();
  const errored =
    command === "sim run" && run.code === 0 && !firingCheck
      ? erroredIterations(run.log, simPath, options.flows).filter((entry) => !breached.has(entry.iteration))
      : [];
  const iterationCount = (run.log.match(/^riptide sim iteration=\d+ /gm) ?? []).length;
  const firstErrored = errored[0];
  const noneCompleted = firstErrored !== undefined && errored.length === iterationCount;

  // Only a run that finished with evidence: one stopped by a failure, by a
  // program that changed mid-run, or whose every iteration errored describes
  // no single version of the crate.
  let provenance: string | null = null;
  if (provenanceDir && sourcesAtStart && run.code === 0 && !noneCompleted) {
    if (compiledAfterBuild && "missing" in compiledAfterBuild) {
      session.ended = "finished, but nothing records which sources it was built from";
      const error = {
        code: "sim_run_sources_unknown",
        message: `the run finished, but ${compiledAfterBuild.missing}, so nothing records which sources it was built from`,
        next: `build the crate with plain \`cargo build --release\` (no other --target), then rerun \`riptide sim run ${simPath} --out ${options.out} --json\``
      };
      if (json) return fail(error, 2, { crate: cwd });
      stderr(chalk.red(`riptide sim: ${error.message}\n`));
      return 2;
    }
    provenance = await runProvenance(work!, provenanceDir, cwd, sourcesAtStart, lockAfterBuild, compiledAfterBuild?.files ?? []);
    if (provenance === null) {
      session.ended = "is not kept, because its sim crate changed while it ran";
      const error = {
        code: "sim_run_inputs_changed",
        message: `the sim crate at ${cwd} changed while it ran, so the run matches neither version`,
        next: `leave the crate unchanged until the run finishes, then rerun \`riptide sim run ${simPath} --out ${options.out} --json\``
      };
      if (json) return fail(error, 2, { crate: cwd });
      stderr(chalk.red(`riptide sim: ${error.message}\n`));
      return 2;
    }
  }

  if (session.signal) return signalExit(session.signal);
  // A run that failed keeps its document too: it is what the failure is read from.
  if (provenanceDir && hasRunDocument(work!)) publishRun(session, work!, provenance);

  // The folder an envelope names: the temporary one is gone once the run is reported.
  const reportedOut = options.out ? path.resolve(io.cwd, options.out) : null;
  // A run without --out keeps its document where [sim.metrics] says, as the runner would.
  const kept = command === "sim run" && !options.out && work ? await keepMetricsFile(cwd, work) : { path: null };
  const runArtifact = reportedOut ? path.join(reportedOut, "guided-sim-run.json") : kept.path;
  const runWarnings = kept.warning ? [kept.warning] : [];
  const runDocument = command === "sim run" && run.code === 0 && work ? path.join(work, "guided-sim-run.json") : null;
  if (runDocument && existsSync(runDocument)) {
    runWarnings.push(...refusedActionWarnings(JSON.parse(await readFile(runDocument, "utf8"))));
  }
  if (!json) {
    if (kept.path) stderr(`  run document kept at ${path.relative(io.cwd, kept.path) || kept.path} ([sim.metrics] filename)\n`);
    for (const warning of runWarnings) stderr(chalk.yellow(`  warning: ${warning}\n`));
  }
  // Warn (never block) at `sim run`: evaluate the run-only honesty gates
  // (positive control + lifecycle) so authoring iterations get early feedback
  // without being stopped. Emit-time enforcement happens at `riptide assess`.
  const gateWarnings =
    run.code === 0 && sweep && work ? await failedRunGates(cwd, work, sweep) : [];


  if (!json) {
    const runFile = work ? path.join(work, "guided-sim-run.json") : null;
    if (command === "sim run" && runFile && existsSync(runFile)) {
      const doc = JSON.parse(await readFile(runFile, "utf8")) as Parameters<typeof renderRunSummary>[0];
      stderr("\n");
      for (const line of renderRunSummary(doc)) stderr(`  ${line}\n`);
      if (options.out) stderr(dim(`  artifact: ${runArtifact}\n`));
      const seed = /^riptide sim failure iteration=\d+ seed=([0-9a-fA-F]+)/m.exec(run.log)?.[1];
      const setup = run.code !== 0 && seed ? await setupFailure(work!, seed, cwd, simPath, options.flows) : undefined;
      if (setup) stderr(chalk.red(`  ${setup.message}\n`) + dim(`  next: ${setup.next}\n`));
    }
    if (firstErrored) {
      const headline = noneCompleted
        ? chalk.red(`riptide sim: all ${iterationCount} iterations errored, so the run has no evidence\n`)
        : chalk.yellow(`  warning: ${errored.length} of ${iterationCount} iterations errored\n`);
      stderr(headline);
      stderr(dim(`  first: ${firstErrored.error ?? "the runner gave no message"}\n  replay: ${firstErrored.replay}\n`));
      if (noneCompleted) return 1;
    }
    if (gateWarnings.length > 0) {
      const blocking = gateWarnings.filter((gate) => gate.status === "fail");
      if (blocking.length > 0) {
        stderr(chalk.yellow(`  warning: ${blocking.length} execution-honesty gate(s) would block at \`riptide assess\`:\n`));
      }
      for (const gate of gateWarnings) {
        stderr(chalk.yellow(`    ${gate.status === "fail" ? "✗" : "!"} ${gate.id}: ${gate.detail}\n`));
      }
    }
    return run.code;
  }

  if (firingCheck) return reportFiringCheck(run, simPath, cwd, io);

  const failureLine = /^riptide sim failure iteration=\d+ seed=([0-9a-fA-F]+)((?: at \S+=\S+)*)$/m.exec(run.log);
  const failingSeed = failureLine?.[1];
  const failingCoordinate = parseFailureCoordinate(failureLine?.[2] ?? "");
  if (command === "sim debug") {
    if (run.code === 0 || failingSeed) {
      const signals = replaySignals(run.log);
      const status = run.code !== 0 ? "failed" : signals.invariant_fires.length > 0 ? "breached" : "passed";
      stdout(
        renderEnvelope(
          successEnvelope("sim debug", {
            crate: cwd,
            seed: options.seed ?? null,
            status,
            failure: run.code === 0 ? null : runnerError(run.log),
            ...signals,
            ticks: replayTicks(run.log),
            log: lines(run.log)
          })
        )
      );
      return 0;
    }
    return fail(runnerFailure(run, command, simPath), run.code, {
      crate: cwd,
      log_tail: tailLines(run.log, LOG_TAIL_LINES)
    });
  }

  if (run.code !== 0) {
    const data = {
      crate: cwd,
      out: reportedOut,
      failing_seed: failingSeed ?? null,
      failing_coordinate: failingCoordinate.length > 0 ? Object.fromEntries(failingCoordinate) : null,
      log_tail: tailLines(run.log, LOG_TAIL_LINES),
      warnings: runWarnings
    };
    const unwritten = /^(?:write|create) guided sim .*$/.exec(runnerError(run.log) ?? "");
    if (unwritten) {
      const next = `free space on that disk, or make the folder writable, then rerun \`riptide sim run ${simPath} --json\``;
      return fail({ code: "sim_run_write_failed", message: `the run finished but its result could not be written: ${work ? unwritten[0].replace(work, path.dirname(work)) : unwritten[0]}`, next }, run.code, data);
    }
    if (!failingSeed) return fail(runnerFailure(run, command, simPath), run.code, data);
    const setup = work ? await setupFailure(work, failingSeed, cwd, simPath, options.flows) : undefined;
    if (setup) return fail(setup, run.code, data);
    const atFlags = failingCoordinate.map(([name, value]) => ` --at ${name}=${value}`).join("");
    return fail(
      {
        code: "sim_run_failed",
        message: `iteration failed at seed ${failingSeed}: ${runnerError(run.log) ?? `sim exited with code ${run.code}`}`,
        next: `replay the failing seed with \`riptide sim debug ${simPath} --seed ${failingSeed}${atFlags}${flowsFlag(options.flows)} --json\`, then repair the flow or invariant its log names`
      },
      run.code,
      data
    );
  }

  if (noneCompleted) {
    const setup = work ? await setupFailure(work, firstErrored.seed, cwd, simPath, options.flows) : undefined;
    const data = { crate: cwd, out: reportedOut, errored_iterations: errored, warnings: runWarnings };
    if (setup) return fail(setup, 1, data);
    return fail(
      {
        code: "sim_run_no_iteration_completed",
        message: `all ${iterationCount} iterations errored, so the run has no evidence; the first: ${firstErrored.error ?? "the runner gave no message"}`,
        next: `replay it with \`${firstErrored.replay}\`, repair the init or flow its log names, then rerun \`riptide sim run ${simPath} --json\``
      },
      1,
      data
    );
  }
  stdout(
    renderEnvelope(
      successEnvelope("sim run", {
        crate: cwd,
        out: reportedOut,
        errored_iterations: errored,
        sweep: sweep
          ? { axes: sweepAxes(sweep), seeds_per_value: sweep.seedsPerValue }
          : null,
        run: work ? await readRunSummary(work, runArtifact ?? null) : null,
        warnings: runWarnings,
        execution_honesty_warnings: gateWarnings.map(({ id, status, detail }) => ({ id, status, detail }))
      })
    )
  );
  return 0;
}

export interface FiringCheckOutcomeJson {
  invariant: string;
  violation: string;
  result: "fired" | "did-not-fire";
  detail: string | null;
}

interface FiringCheckReportJson {
  seed: string;
  flows_per_iteration: number;
  invariants: FiringCheckOutcomeJson[];
}

/** The `sim run --firing-check --json` envelope, from the runner's report line. */
function reportFiringCheck(
  run: CargoOutcome,
  simPath: string,
  crate: string,
  io: ResolvedCommandIO
): number {
  const rerun = `riptide sim run ${simPath} --firing-check --json`;
  const fail = (error: CommandError, code: number, data: unknown): number => {
    io.stdout(renderEnvelope(errorEnvelope("sim run", error, data)));
    return code;
  };
  const line = /^riptide firing-check (.+)$/m.exec(run.log)?.[1];
  if (run.code !== 0 || !line) {
    return fail(
      {
        code: "sim_firing_check_failed",
        message:
          runnerError(run.log) ??
          `the sim exited with code ${run.code} without a Firing Check report`,
        next: `repair the init or flow named in data.log_tail so one seed reaches the end of its run, then rerun \`${rerun}\``
      },
      run.code === 0 ? 1 : run.code,
      { crate, log_tail: tailLines(run.log, LOG_TAIL_LINES) }
    );
  }
  const report = JSON.parse(line) as FiringCheckReportJson;
  const data = {
    crate,
    seed: report.seed,
    flows: report.flows_per_iteration,
    invariants: report.invariants,
    fired: report.invariants.filter((outcome) => outcome.result === "fired").length,
    did_not_fire: report.invariants.filter((outcome) => outcome.result === "did-not-fire").length
  };
  if (report.invariants.length === 0) {
    return fail(
      {
        code: "sim_firing_check_undeclared",
        message: "the sim declares no Firing Check violations",
        next: `declare one FiringCheck per invariant in ${path.join(simPath, "src", "violations.rs")} (returned by the sim's #[violations] method), then rerun \`${rerun}\``
      },
      2,
      data
    );
  }
  io.stdout(renderEnvelope(successEnvelope("sim run", data)));
  return 0;
}

function describeSweep(sweep: SweepConfig): string {
  const axes = sweepAxes(sweep);
  const coordinates = axes.reduce((acc, axis) => acc * axis.values.length, 1);
  const description =
    axes.length === 1
      ? `${axes[0]!.name} over ${axes[0]!.values.length} value(s)`
      : `${axes.length} axes (${axes.map((axis) => axis.name).join(", ")}) over ${coordinates} coordinate(s)`;
  return `${description} x ${sweep.seedsPerValue} seed(s)`;
}

/**
 * The coordinate a debug replay runs its seed at: one `name=value` per axis
 * the sim's `[sim.sweep]` declares, in declared order. A sim without a sweep
 * takes none.
 */
function resolveReplayCoordinate(
  sweep: SweepConfig | null,
  at: string[]
): { axes: Array<[string, number]> } | { error: CommandError } {
  const axisNames = sweep ? sweepAxes(sweep).map((axis) => axis.name) : [];
  const given = new Map<string, number>();
  for (const entry of at) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(-?\d+(?:\.\d+)?(?:e-?\d+)?)$/.exec(entry);
    const name = match?.[1];
    const value = match ? Number(match[2]) : Number.NaN;
    if (!name || !Number.isFinite(value) || !axisNames.includes(name)) {
      return {
        error: {
          code: "sim_debug_coordinate_invalid",
          message: `--at ${entry} does not name a declared sweep axis with a number (declared: ${axisNames.join(", ") || "none"})`,
          next: axisNames.length > 0
            ? `pass ${axisNames.map((axis) => `--at ${axis}=<value>`).join(" ")} with the iteration's parameters`
            : "drop --at: this sim declares no [sim.sweep]"
        }
      };
    }
    given.set(name, value);
  }
  const missing = axisNames.filter((name) => !given.has(name));
  if (missing.length > 0) {
    return {
      error: {
        code: "sim_debug_coordinate_required",
        message: `this sim sweeps ${axisNames.join(", ")}, so a seed alone does not identify an iteration; without the coordinate the replay runs the flows at no sweep value`,
        next: `pass ${missing.map((axis) => `--at ${axis}=<value>`).join(" ")}, taking each value from the iteration's \`parameters\` in guided-sim-run.json`
      }
    };
  }
  return { axes: axisNames.map((name) => [name, given.get(name)!]) };
}

/** The parameters, metrics and invariant fires a replayed iteration recorded, from the runner's signal lines. */
function replaySignals(log: string): {
  parameters: Record<string, number>;
  metrics: Record<string, number>;
  invariant_fires: string[];
  invariant_steps: Array<{ invariant: string; step: number; outcome: string; service?: string }>;
} {
  const named = (kind: string) =>
    Object.fromEntries(
      [...log.matchAll(new RegExp(`^riptide sim ${kind} (\\S+)=(\\S+)$`, "gm"))].map((match) => [
        match[1]!,
        Number(match[2])
      ])
    );
  return {
    parameters: named("parameter"),
    metrics: named("metric"),
    invariant_fires: [...log.matchAll(/^riptide sim invariant_fire (\S+)$/gm)].map((match) => match[1]!),
    // Each change in what the checks after every flow step found, and the
    // service it followed when it was not the flow itself.
    invariant_steps: [
      ...log.matchAll(/^riptide sim invariant_step (\S+) step=(\d+) (held|breached|unavailable)(?: after=(\S+))?$/gm)
    ].map((match) => ({
      invariant: match[1]!,
      step: Number(match[2]),
      outcome: match[3]!,
      ...(match[4] ? { service: match[4] } : {})
    }))
  };
}

interface ReplayTick {
  /** `init` before the first flow step, `flow` during one, `between` steps (services), `end` after the last. */
  phase: "init" | "flow" | "between" | "end";
  /** The flow step index; for `between`, the step it follows. */
  tick: number | null;
  flow: string | null;
  transactions: ReplayTransaction[];
  /** For a `flow` tick: the metrics recorded by the end of it, when any were. */
  metrics_after?: Record<string, number>;
}

interface ReplayTransaction {
  label: string;
  ok: boolean;
  error: string | null;
  /** Who the transaction was sent as, when the runtime recorded it. */
  actor?: string;
  /** The refusing error's name, when the runtime could name it. */
  error_name?: string;
}

/** The replay log's transactions grouped under the tick each ran in. */
function replayTicks(log: string): ReplayTick[] {
  const ticks: ReplayTick[] = [];
  for (const line of log.split("\n")) {
    const header = /^riptide sim tick (?:(init|end)|after (\d+)|(\d+) flow=(\S+))$/.exec(line);
    if (header) {
      const [, edge, after, step, flow] = header;
      ticks.push(
        edge
          ? { phase: edge as "init" | "end", tick: null, flow: null, transactions: [] }
          : after !== undefined
            ? { phase: "between", tick: Number(after), flow: null, transactions: [] }
            : { phase: "flow", tick: Number(step), flow: flow!, transactions: [] }
      );
      continue;
    }
    const current = ticks.at(-1);
    if (!current) continue;
    const tx = /^tx label=(\S+) ok=(true|false)\b(?:.* actor=(\S+))?/.exec(line);
    if (tx) {
      current.transactions.push({
        label: tx[1]!,
        ok: tx[2] === "true",
        error: null,
        ...(tx[3] ? { actor: tx[3] } : {})
      });
      continue;
    }
    const last = current.transactions.at(-1);
    if (!last) continue;
    const errorName = /^ {2}error_name=(\S+)$/.exec(line);
    if (errorName) {
      last.error_name = errorName[1]!;
      continue;
    }
    const error = /^ {2}error=(.*)$/.exec(line);
    if (error) last.error = error[1]!;
  }
  for (const [, step, pairs] of log.matchAll(/^riptide sim flow_metrics (\d+) (.*)$/gm)) {
    const tick = ticks.find((candidate) => candidate.phase === "flow" && candidate.tick === Number(step));
    if (!tick) continue;
    tick.metrics_after = Object.fromEntries(
      pairs!.split(" ").map((pair) => {
        const at = pair.lastIndexOf("=");
        return [pair.slice(0, at), Number(pair.slice(at + 1))];
      })
    );
  }
  return ticks;
}

interface ErroredIteration {
  iteration: number;
  seed: string;
  coordinate: Record<string, number> | null;
  error: string | null;
  replay: string;
}

/**
 * The failure of an iteration that stopped in `init`, before any flow ran:
 * tick 0 was never built, so the run says nothing about the program. The
 * crate's src/genesis.rs, when it has one, came from the adapter's recipe.
 */
async function setupFailure(
  runDir: string,
  seed: string,
  crate: string,
  simPath: string,
  flows: string | undefined
): Promise<{ code: string; message: string; next: string } | undefined> {
  let doc: { iterations?: Array<{ seed?: unknown; first_failure?: { stage?: unknown; failure_message?: unknown } | null }> };
  try {
    doc = JSON.parse(await readFile(path.join(runDir, "guided-sim-run.json"), "utf8")) as typeof doc;
  } catch {
    return undefined;
  }
  const iteration = (doc.iterations ?? []).find((entry) => entry.seed === seed);
  if (iteration?.first_failure?.stage !== "init") return undefined;
  const reason = typeof iteration.first_failure.failure_message === "string" ? iteration.first_failure.failure_message : "init returned an error";
  const recipe = existsSync(path.join(crate, "src", "genesis.rs"));
  return {
    code: "sim_setup_failed",
    message: `tick-0 setup failed before any flow ran, so the run is no evidence about the program: ${reason.split("\n")[0]}`,
    next: recipe
      ? `fix the [genesis] step or expect it names in the adapter (or flows::after_genesis), rerun \`riptide sim generate\`, then \`riptide sim run ${simPath}${flowsFlag(flows)} --json\``
      : `fix flows::init where it points, then rerun \`riptide sim run ${simPath}${flowsFlag(flows)} --json\``
  };
}

/** The iterations of the run artifact in `runDir` that recorded an invariant fire. */
async function breachedIterations(runDir: string): Promise<Set<number>> {
  let doc: { iterations?: Array<{ iteration?: unknown; invariant_fires?: unknown }> };
  try {
    doc = JSON.parse(await readFile(path.join(runDir, "guided-sim-run.json"), "utf8")) as typeof doc;
  } catch {
    return new Set();
  }
  const breached = new Set<number>();
  for (const entry of doc.iterations ?? []) {
    if (typeof entry.iteration === "number" && Array.isArray(entry.invariant_fires) && entry.invariant_fires.length > 0) {
      breached.add(entry.iteration);
    }
  }
  return breached;
}

/** Each iteration the runner reported as errored, with the command that replays it. */
function erroredIterations(log: string, simPath: string, flows: string | undefined): ErroredIteration[] {
  const failure = /^riptide sim failure iteration=(\d+) seed=([0-9a-fA-F]+)((?: at \S+=\S+)*)\n(?:riptide sim iteration_error (.*)$)?/gm;
  return [...log.matchAll(failure)].map((match) => {
    const coordinate = parseFailureCoordinate(match[3] ?? "");
    const at = coordinate.map(([name, value]) => ` --at ${name}=${value}`).join("");
    return {
      iteration: Number(match[1]),
      seed: match[2]!,
      coordinate: coordinate.length > 0 ? Object.fromEntries(coordinate) : null,
      error: match[4] ?? null,
      replay: `riptide sim debug ${simPath} --seed ${match[2]}${at}${flowsFlag(flows)} --json`
    };
  });
}

/** ` --flows N` for a replay of an iteration that ran more than the default one flow. */
function flowsFlag(flows: string | undefined): string {
  return flows !== undefined && Number(flows) > 1 ? ` --flows ${flows}` : "";
}

/** `[name, value]` pairs from a runner failure line's ` at name=value` suffix. */
function parseFailureCoordinate(suffix: string): Array<[string, number]> {
  return [...suffix.matchAll(/ at (\S+?)=(\S+)/g)].map((match) => [match[1]!, Number(match[2])]);
}

function spawnCargo(
  args: string[],
  cwd: string,
  io: ResolvedCommandIO,
  output: "capture" | "show" | "show-and-record",
  session: Session
): Promise<CargoOutcome> {
  return new Promise((resolve, reject) => {
    // An interrupt that came while the command was still preparing starts nothing.
    if (session.signal) return resolve({ code: signalExit(session.signal), log: "", interrupted: session.signal });
    let log = "";
    session.log = "";
    const record = (chunk: string) => {
      log += chunk;
      session.log = log;
    };
    const handle = (show: (chunk: string) => void) =>
      output === "capture"
        ? record
        : output === "show"
          ? show
          : (chunk: string) => {
              record(chunk);
              show(chunk);
            };
    const child = spawn("cargo", args, {
      cwd,
      stdio: output === "show" && !io.injected ? "inherit" : ["ignore", "pipe", "pipe"],
      env: simCargoEnv(cwd)
    });
    session.children.add(child);
    child.stdout?.setEncoding("utf8").on("data", handle(io.stdout));
    child.stderr?.setEncoding("utf8").on("data", handle(io.stderr));
    child.once("error", (error) => {
      session.children.delete(child);
      reject(error);
    });
    // Stopped, it is done when cargo exits: a process cargo started may hold the pipes open after.
    child.once("exit", () => {
      if (!session.signal) return;
      session.children.delete(child);
      resolve({ code: signalExit(session.signal), log, interrupted: session.signal });
    });
    child.once("close", (closeCode, killedBy) => {
      session.children.delete(child);
      if (session.signal) return resolve({ code: signalExit(session.signal), log, interrupted: session.signal });
      resolve(killedBy ? { code: signalExit(killedBy), log, killedBy } : { code: closeCode ?? 1, log });
    });
  });
}

/** The runner's own error line (`riptide sim: <error>`), if it printed one. */
function runnerError(log: string): string | undefined {
  const matches = [...log.matchAll(/^riptide sim: (.+)$/gm)];
  return matches.at(-1)?.[1];
}

function runnerFailure(run: CargoOutcome, command: string, simPath: string): CommandError {
  return {
    code: "sim_runner_failed",
    message: runnerError(run.log) ?? `the sim exited with code ${run.code} before any iteration failed`,
    next: `fix the runner error shown in data.log_tail (an invalid option, or a setup piece the sim's init needs), then rerun \`riptide ${command} ${simPath} --json\``
  };
}

export interface SimRunSummaryJson {
  /** The run document, or null when it went to a temporary folder. */
  artifact: string | null;
  status: unknown;
  base_seed: unknown;
  retained_failing_seed: unknown;
  totals: unknown;
}

/** The run's summary; `artifact` is where its document stays, null when nowhere does. */
async function readRunSummary(outDir: string, artifact: string | null): Promise<SimRunSummaryJson | null> {
  const runFile = path.join(outDir, "guided-sim-run.json");
  if (!existsSync(runFile)) return null;
  const doc = JSON.parse(await readFile(runFile, "utf8")) as Record<string, unknown>;
  return {
    artifact,
    status: doc.status ?? null,
    base_seed: doc.base_seed ?? null,
    retained_failing_seed: doc.retained_failing_seed ?? null,
    totals: doc.totals ?? null
  };
}

function lines(text: string): string[] {
  return text.split("\n").filter((line) => line.length > 0);
}

function headLines(text: string, count: number): string[] {
  return lines(text).slice(0, count);
}

function tailLines(text: string, count: number): string[] {
  return lines(text).slice(-count);
}

async function realPath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * The text of the `run-provenance.json` that goes beside the run in `runDir`,
 * naming the crate and the inputs it was built and run with. Null when the
 * crate's inputs changed during the run.
 */
async function runProvenance(
  work: string,
  runDir: string,
  crateDir: string,
  sourcesAtStart: string,
  lockAfterBuild: string | null,
  compiled: RunFile[]
): Promise<string | null> {
  const runBytes = await readFile(path.join(work, "guided-sim-run.json"));
  if ((await crateSourcesSha256(crateDir)) !== sourcesAtStart) return null;
  if ((await crateLockSha256(crateDir)) !== lockAfterBuild) return null;
  if ((await changedRunFile(crateDir, compiled)) !== null) return null;
  // Recorded after the run: the fork snapshots it fetched and the lockfile
  // the build resolved are what a rerun would use.
  const provenance: RunProvenance = {
    schema_version: RUN_PROVENANCE_SCHEMA,
    run_sha256: sha256Hex(runBytes),
    crate: posix(path.relative(runDir, crateDir)) || ".",
    package: await cratePackageName(crateDir),
    inputs_sha256: await crateInputsSha256(crateDir),
    compiled
  };
  return `${JSON.stringify(provenance, null, 2)}\n`;
}

/** The run-only honesty gates (positive control + lifecycle) that fail over a freshly written guided-sim-run.json. */
async function failedRunGates(
  cwd: string,
  outDir: string,
  sweep: SweepConfig
): Promise<GateResult[]> {
  const sweepName = sweep.name;
  try {
    const runFile = path.join(outDir, "guided-sim-run.json");
    if (!existsSync(runFile)) return [];
    const runDoc = JSON.parse(await readFile(runFile, "utf8")) as GuidedSimRunDocument;
    const manifestPath = path.join(cwd, "Riptide.toml");
    const positiveControl = await readPositiveControlConfig(manifestPath, sweepName);
    const lifecycle = await readLifecycleConfig(manifestPath);
    const gates = [
      evaluatePositiveControl(runDoc, positiveControl),
      evaluateLifecycle(runDoc, lifecycle),
      evaluateSweepRead(runDoc, sweepAxes(sweep).map((axis) => axis.name)),
      evaluatePersonasActed(runDoc, await generatedActingPersonas(cwd))
    ];
    return gates.filter((gate): gate is GateResult => gate !== null && gate.status !== "pass");
  } catch {
    // Best-effort warning; never fail the run on gate-evaluation trouble.
    return [];
  }
}

async function writeGuidedSimRerunScript(
  simPath: string,
  options: RunOptions,
  baseCwd: string
): Promise<void> {
  if (!options.out) return;
  const outDir = path.resolve(baseCwd, options.out);
  makeFolder(outDir);
  const parts = [
    "riptide",
    "sim",
    "run",
    shellQuotePath(path.resolve(baseCwd, simPath))
  ];
  if (options.iterations) parts.push("--iterations", shellQuotePath(options.iterations));
  if (options.flows) parts.push("--flows", shellQuotePath(options.flows));
  if (options.seed) parts.push("--seed", shellQuotePath(options.seed));
  parts.push("--out", shellQuotePath(outDir));

  const rerunPath = path.join(outDir, "rerun.sh");
  writeWhole(rerunPath, `#!/bin/sh\nset -eu\n${parts.join(" ")}\n`);
  await chmod(rerunPath, 0o755);
}

function shellQuotePath(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export async function runSimFork(options: ForkOptions, deps: SimCommandDeps = {}): Promise<number> {
  const { stdout, stderr, cwd } = resolveCommandIO(deps);
  const outPath = path.resolve(cwd, options.out);
  const succeed = (reused: boolean, human: string): number => {
    if (options.json) {
      stdout(
        renderEnvelope(
          successEnvelope("sim fork", {
            address: options.address,
            cluster: options.cluster,
            out: outPath,
            reused
          })
        )
      );
    } else {
      stdout(human);
    }
    return 0;
  };
  try {
    if (existsSync(outPath) && options.overwrite !== true) {
      try {
        const raw = await readFile(outPath, "utf8");
        validateReusableSnapshot(raw, options.address, outPath);
      } catch (err) {
        throw new SimCommandError(
          errMessage(err),
          "sim_fork_cache_invalid",
          `rerun \`riptide sim fork --address ${options.address} --out ${options.out} --overwrite --json\` to refresh the snapshot`
        );
      }
      return succeed(true, `riptide sim fork: reused cached snapshot ${outPath}\n`);
    }

    const account = await fetchAccountSnapshot(options.address, options.cluster);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(
      outPath,
      JSON.stringify(snapshotJson(options.address, options.cluster, outPath, account), null, 2),
      "utf8"
    );
    return succeed(
      false,
      `riptide sim fork: wrote ${options.address} from ${options.cluster} to ${outPath}\n`
    );
  } catch (err) {
    return reportCaughtFailure(
      "sim fork",
      err,
      { code: "sim_fork_failed", next: `check that ${path.dirname(outPath)} is writable, then rerun` },
      options.json,
      { stdout, stderr },
      "riptide sim fork"
    );
  }
}

function validateReusableSnapshot(raw: string, expectedAddress: string, filename: string): void {
  const parsed = JSON.parse(raw) as unknown;
  if (!isRecord(parsed)) {
    throw new Error(`cached snapshot ${filename} must be a JSON object`);
  }
  const declared = typeof parsed.pubkey === "string" ? parsed.pubkey : undefined;
  const provenanceAddress = isRecord(parsed.provenance) && typeof parsed.provenance.address === "string"
    ? parsed.provenance.address
    : undefined;
  const cachedAddress = declared ?? provenanceAddress;
  if (cachedAddress === undefined) {
    throw new Error(
      `cached snapshot ${filename} is missing pubkey provenance; pass --overwrite to refresh it`
    );
  }
  if (cachedAddress !== expectedAddress) {
    throw new Error(
      `cached snapshot ${filename} pubkey ${cachedAddress} does not match requested address ${expectedAddress}; pass --overwrite to refresh it`
    );
  }

  const account = snapshotAccountValue(parsed);
  if (!isRecord(account)) {
    throw new Error(`cached snapshot ${filename} is missing account data`);
  }
  if (typeof account.owner !== "string") {
    throw new Error(`cached snapshot ${filename} is missing account.owner`);
  }
  if (typeof account.lamports !== "number" || !Number.isSafeInteger(account.lamports) || account.lamports < 0) {
    throw new Error(`cached snapshot ${filename} has invalid account.lamports`);
  }
  validateSnapshotData(account.data, filename);
}

function snapshotAccountValue(parsed: Record<string, unknown>): unknown {
  if (isRecord(parsed.account)) return parsed.account;
  if (isRecord(parsed.result)) {
    const value = parsed.result.value;
    if (isRecord(value)) return value;
  }
  return parsed;
}

function validateSnapshotData(data: unknown, filename: string): void {
  const encoded = typeof data === "string"
    ? data
    : Array.isArray(data) && typeof data[0] === "string"
      ? data[0]
      : undefined;
  if (encoded === undefined) {
    throw new Error(`cached snapshot ${filename} data must be base64 or [base64, encoding]`);
  }
  const encoding = Array.isArray(data) && typeof data[1] === "string"
    ? data[1].toLowerCase()
    : "base64";
  if (encoding !== "base64") {
    throw new Error(`cached snapshot ${filename} uses unsupported data encoding ${encoding}`);
  }
  if (!isStrictBase64(encoded)) {
    throw new Error(`cached snapshot ${filename} data is not valid standard base64`);
  }
}

function isStrictBase64(value: string): boolean {
  if (value.length === 0) return true;
  if (value.length % 4 !== 0) return false;
  return /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface RpcAccount {
  contextSlot?: number;
  lamports: number;
  data: [string, string];
  owner: string;
  executable: boolean;
  rentEpoch: number;
}

async function fetchAccountSnapshot(address: string, cluster: string): Promise<RpcAccount> {
  const url = clusterUrl(cluster);
  const fetchFailed = (message: string) =>
    new SimCommandError(
      message,
      "sim_fork_fetch_failed",
      "check the --cluster alias or RPC URL and network access, then rerun"
    );
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getAccountInfo",
        params: [address, { encoding: "base64", commitment: "confirmed" }]
      })
    });
  } catch (err) {
    throw fetchFailed(errMessage(err));
  }
  if (!response.ok) {
    throw fetchFailed(`RPC ${url} returned HTTP ${response.status}`);
  }
  const body = await response.json() as {
    error?: unknown;
    result?: { context?: { slot?: number }; value?: Omit<RpcAccount, "contextSlot"> | null };
  };
  if (body.error) throw fetchFailed(`RPC ${url} returned ${JSON.stringify(body.error)}`);
  const value = body.result?.value;
  if (!value) {
    throw new SimCommandError(
      `account ${address} does not exist on ${url}`,
      "sim_fork_account_not_found",
      "check --address and --cluster: the account must exist on that cluster"
    );
  }
  return { ...value, contextSlot: body.result?.context?.slot };
}

function snapshotJson(address: string, cluster: string, filename: string, account: RpcAccount): unknown {
  const data = account.data[0] ?? "";
  return {
    pubkey: address,
    account: {
      lamports: account.lamports,
      data: account.data,
      owner: account.owner,
      executable: account.executable,
      rentEpoch: account.rentEpoch
    },
    provenance: {
      address,
      cluster,
      fetched_slot: account.contextSlot ?? null,
      owner: account.owner,
      executable: account.executable,
      data_hash: createHash("sha256").update(Buffer.from(data, "base64")).digest("hex"),
      filename
    }
  };
}

function clusterUrl(cluster: string): string {
  switch (cluster) {
    case "m":
    case "mainnet":
    case "mainnet-beta":
      return "https://api.mainnet-beta.solana.com";
    case "d":
    case "devnet":
      return "https://api.devnet.solana.com";
    case "t":
    case "testnet":
      return "https://api.testnet.solana.com";
    default:
      return cluster;
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Copy a temporary run's document to the `[sim.metrics]` file. `path` is where
 * it went, null when no file is named, no document was written, or the copy
 * could not be made; `warning` says why it was not.
 */
async function keepMetricsFile(crateDir: string, runDir: string): Promise<{ path: string | null; warning?: string }> {
  const target = await readMetricsFile(crateDir);
  const runFile = path.join(runDir, "guided-sim-run.json");
  if (!target || !existsSync(runFile)) return { path: null };
  if (existsSync(path.join(path.dirname(target), RUN_PROVENANCE_FILE))) {
    return {
      path: null,
      warning: `the run document was not kept at ${target}: that folder holds another run's evidence (${RUN_PROVENANCE_FILE}); name a [sim.metrics] filename outside it, or pass --out`
    };
  }
  try {
    await mkdir(path.dirname(target), { recursive: true });
    writeWhole(target, await readFile(runFile));
    return { path: target };
  } catch (error) {
    return {
      path: null,
      warning: `the run document could not be kept at ${target} ([sim.metrics] filename): ${error instanceof Error ? error.message : String(error)}`
    };
  }
}
