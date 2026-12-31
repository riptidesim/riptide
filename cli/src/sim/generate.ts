import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { loadAdapter, type AdapterLoadError } from "../adapter/resolve.js";
import { cliPackageRootFromModule, monorepoRootFromModule } from "../orchestrator/index.js";
import { resolveAdapterRuntime, resolveRuntimePath, type Adapter } from "../schemas/adapter.js";
import { wireFloorInvariants, type Family, type WiredFloorInvariant } from "./floor-invariants.js";
import { readAnchorProgramFacts } from "./anchor-source.js";
import { planGenesis } from "./genesis.js";
import { loadGenericIdl, type GenericIdl } from "./idl.js";
import { filledOptionalAccounts, idlForAdapter } from "./optional-accounts.js";
import { renderAccounts } from "./render-accounts.js";
import {
  buildRecipeSetupReport,
  buildSetupGapsReport,
  renderSetupGapsJson,
  renderSetupGapsSummary,
  SETUP_GAPS_FILENAME,
  type SetupGapsReport
} from "./setup-gaps.js";
import { renderBootstrapManifest } from "./render-manifest.js";
import { renderInvariants, renderSemantics, renderViolations, uncheckedInvariants } from "./render-invariants.js";
import { ambiguouslyBoundObservations, argLiteralProblems, declaredObservationReads, partlyBoundObservations, renderExecutor, unobservedTriggers, renderFlows, renderFlowsStub, renderRecipeFlows } from "./render-flows.js";
import { compileRecipe } from "./render-genesis.js";
import { generationFingerprint, writeGeneratedFrom } from "./generated-from.js";
import { recipeIdlProblems } from "./recipe-idl.js";
import {
  renderMain,
  renderOracleService,
  renderServicesMod,
  renderTypesExt,
  simCrateName
} from "./render-main.js";
import { renderTypes } from "./render-types.js";

export interface SimGenerateOptions {
  adapter?: string;
  dir?: string;
  forceGenerated?: boolean;
  regenTypesOnly?: boolean;
  /**
   * Where the genesis summary is written. Defaults to stderr so `--json`
   * consumers keep a clean stdout; pass a sink to silence it.
   */
  writeSummary?: (text: string) => void;
}

export interface SimGenerateResult {
  dir: string;
  manifestPath: string;
  bootstrapManifestPath: string;
  adapterPath: string;
  idlPath: string;
  /**
   * The tick-0 genesis classification and its on-disk report. Undefined only for
   * `regenTypesOnly` refreshes, which preserve the existing report alongside the
   * user-owned files it describes.
   */
  setupGaps?: SetupGapsReport;
  setupGapsPath?: string;
  /** The adapter's family and how each of its Floor Invariants is wired into the sim. */
  floorInvariants: { family: Family; floors: WiredFloorInvariant[] };
  /** Declared or Floor Invariants the generated sim leaves out, and why. */
  uncheckedInvariants: Array<{ invariant: string; reason: string }>;
  /** Problems that do not stop generation but change what the sim will do. */
  warnings: string[];
}

export type SimGenerateErrorCode =
  | "sim_adapter_not_found"
  | "sim_adapter_invalid"
  | "sim_adapter_unsupported"
  | "sim_idl_invalid"
  | "sim_runtime_missing"
  | "sim_generated_file_collision";

/** A `sim generate` / `sim refresh` failure the Skill can repair: a stable code and the next action. */
export class SimGenerateError extends Error {
  readonly code: SimGenerateErrorCode;
  readonly next: string;
  constructor(message: string, code: SimGenerateErrorCode, next: string) {
    super(message);
    this.name = "SimGenerateError";
    this.code = code;
    this.next = next;
  }
}

/** The adapter `adapterArg` names and the program IDL it points at, or the named failure. */
export async function loadSimInputs(
  cwd: string,
  adapterArg: string | undefined
): Promise<{ resolved: { path: string; adapter: Adapter }; idl: GenericIdl; idlPath: string }> {
  const resolved = await resolveAdapterForSim(cwd, adapterArg);
  const runtime = resolveAdapterRuntime(resolved.adapter);
  if (runtime !== "generic") {
    throw new SimGenerateError(
      `guided simulations currently require an IDL-backed generic adapter; ${resolved.path} resolves to ${runtime}`,
      "sim_adapter_unsupported",
      `set runtime = "generic" and idl_path in ${resolved.path}, then rerun`
    );
  }
  if (!resolved.adapter.idl_path) {
    throw new SimGenerateError(
      `${resolved.path} does not declare idl_path`,
      "sim_adapter_unsupported",
      `set idl_path in ${resolved.path} to the program's Anchor IDL, then rerun`
    );
  }

  const idlPath = resolveRuntimePath(resolved.adapter.idl_path, resolved.path);
  let idl: GenericIdl;
  try {
    idl = idlForAdapter(await loadGenericIdl(idlPath), resolved.adapter);
  } catch (err) {
    throw new SimGenerateError(
      err instanceof Error ? err.message : String(err),
      "sim_idl_invalid",
      `rebuild the program's IDL (anchor build) or point idl_path in ${resolved.path} at a readable Anchor IDL, then rerun`
    );
  }
  return { resolved, idl, idlPath };
}

export async function generateSim(
  cwd: string,
  options: SimGenerateOptions
): Promise<SimGenerateResult> {
  const { resolved, idl, idlPath } = await loadSimInputs(cwd, options.adapter);
  const unreadObservations = declaredObservationReads(resolved.adapter, idl).problems;
  if (unreadObservations.length > 0) {
    throw new SimGenerateError(
      `${resolved.path}: an observation cannot be read from its account: ${unreadObservations.join("; ")}`,
      "sim_adapter_invalid",
      `fix each named [observations] entry's \`from\` in ${resolved.path}, then rerun`
    );
  }
  let recipe: string | undefined;
  if (resolved.adapter.genesis) {
    const compiled = recipeIdlProblems(resolved.adapter.genesis, resolved.adapter.instructions, idl);
    const built = compiled.length === 0 ? compileRecipe(resolved.adapter, idl) : { problems: compiled };
    if (built.problems.length > 0) {
      throw new SimGenerateError(
        `${resolved.path}: ${built.problems.join("; ")}`,
        "sim_adapter_invalid",
        `change each named [genesis] entry, then rerun`
      );
    }
    recipe = built.genesisRs!;
  }
  const argProblems = argLiteralProblems(resolved.adapter, idl);
  if (argProblems.length > 0) {
    throw new SimGenerateError(
      `${resolved.path}: ${argProblems.join("; ")}`,
      "sim_adapter_invalid",
      `change each value in ${resolved.path} to one its IDL type holds, and set each persona value an instruction reads, then rerun`
    );
  }
  const outDir = path.resolve(cwd, options.dir ?? ".riptide/sim");
  const srcDir = path.join(outDir, "src");
  // Checked before any file is written, so a refused migration leaves the crate as it was.
  if (recipe !== undefined && !options.forceGenerated) await refuseFlowsInitWithRecipe(path.join(srcDir, "flows.rs"));
  const servicesDir = path.join(srcDir, "services");
  const manifestPath = path.join(outDir, "Cargo.toml");
  const bootstrapManifestPath = path.join(outDir, "Riptide.toml");
  const forceUserOwned = options.forceGenerated === true;
  // Relative to the sim crate, so a committed .riptide/ builds on any checkout.
  const programSoPath = resolved.adapter.program_so
    ? path
        .relative(outDir, resolveRuntimePath(resolved.adapter.program_so, resolved.path))
        .split(path.sep)
        .join("/")
    : undefined;
  // The genesis summary is the only operator-visible string this module emits.
  // It lives here rather than in the command wrapper so every caller of
  // `generateSim` — CLI, orchestrator, skill — sees the same routing copy.
  const writeSummary = options.writeSummary ?? ((text: string) => process.stderr.write(text));
  let setupGaps: SetupGapsReport | undefined;
  const warnings: string[] = [];
  let setupGapsPath: string | undefined;

  if (!forceUserOwned) await refuseToOverwriteAuthoredFiles(srcDir, ["executor.rs", "semantics.rs"]);
  await mkdir(servicesDir, { recursive: true });
  await writeFile(path.join(srcDir, "types.rs"), renderTypes(idl), "utf8");
  await writeFile(path.join(srcDir, "accounts.rs"), renderAccounts(resolved.adapter), "utf8");
  // Derived from the adapter and IDL like the builders, so refresh rewrites it too.
  await writeFile(path.join(srcDir, "executor.rs"), renderExecutor(resolved.adapter, idl), "utf8");
  await writeFile(path.join(srcDir, "semantics.rs"), renderSemantics(resolved.adapter, idl), "utf8");

  // The rest of the generated set goes with them, refresh included: the
  // semantics.rs just written calls into main.rs and the runtime, so an older
  // copy of either would leave a crate that does not build, or never runs a
  // check the adapter declares.
  const runtimeSource = resolveRuntimeSource();
  if (!runtimeSource) {
    throw new SimGenerateError(
      "guided simulation runtime crates were not found in the source checkout or packaged CLI runtime",
      "sim_runtime_missing",
      "reinstall the pinned Engine; its package ships the guided-sim runtime crates"
    );
  }
  const runtimePaths = await materializeRuntime(outDir, runtimeSource);
  await writeFile(manifestPath, renderCargoToml(simCrateName(resolved.path), runtimePaths), "utf8");
  await writeFile(
    path.join(srcDir, "main.rs"),
    renderMain(resolved.adapter, {
      adapterPath: resolved.path,
      idlProgramId: idl.address,
      programSoPath,
      recipe: recipe !== undefined,
      checkBindings: recipe !== undefined && (resolved.adapter.genesis?.bindings.length ?? 0) > 0
    }),
    "utf8"
  );
  await copyRuntimeLockfile(outDir, runtimeSource);
  await writeGeneratedFrom(outDir, resolved.path, resolved.adapter, await generationFingerprint(resolved.adapter, resolved.path));

  if (recipe !== undefined) {
    await writeFile(path.join(srcDir, "genesis.rs"), recipe, "utf8");
  } else {
    // A recipe removed from the adapter takes its generated genesis with it; a file the author wrote stays.
    const stale = path.join(srcDir, "genesis.rs");
    if (existsSync(stale) && (await readFile(stale, "utf8")).startsWith(GENERATED_MARKER)) await rm(stale);
  }

  if (!options.regenTypesOnly) {
    if (recipe !== undefined) {
      const flowsPath = path.join(srcDir, "flows.rs");
      const flowsAuthored = existsSync(flowsPath) && !forceUserOwned;
      await writeIfFirst(flowsPath, renderRecipeFlows(), forceUserOwned);
      setupGaps = buildRecipeSetupReport({
        adapterPath: path.relative(outDir, resolved.path).split(path.sep).join("/"),
        flowsAuthored
      });
      setupGapsPath = path.join(outDir, SETUP_GAPS_FILENAME);
      await writeFile(setupGapsPath, renderSetupGapsJson(setupGaps), "utf8");
      writeSummary(renderSetupGapsSummary(setupGaps, setupGapsPath));
    } else {
      const genesis = planGenesis(resolved.adapter, idl, await readAnchorProgramFacts(idlPath));
      const flowsPath = path.join(srcDir, "flows.rs");
      // The stub written while the adapter mapped no action is not the author's:
      // keeping it once actions are mapped would run a sim that sends nothing.
      const untouchedStub =
        existsSync(flowsPath) && (await readFile(flowsPath, "utf8")).replace(/\r\n/g, "\n") === renderFlowsStub();
      const flowsAuthored = existsSync(flowsPath) && !forceUserOwned && !untouchedStub;
      await writeIfFirst(flowsPath, renderFlows(resolved.adapter, idl, genesis), forceUserOwned || untouchedStub);
      const authoredFlows = flowsAuthored ? await readFile(flowsPath, "utf8") : "";
      if (authoredFlows.includes("struct GeneratedExecutor")) {
        warnings.push(
          "src/flows.rs predates src/executor.rs and still holds its own persona roster and executor, so adapter changes to personas and instruction mappings do not reach the sim. Move your init into a fresh flows.rs: rename the old one, rerun `riptide sim generate`, and copy init back."
        );
      } else if (authoredFlows.includes("build_runtime()")) {
        warnings.push(
          "src/flows.rs calls `build_runtime()`, which now takes the world so each iteration seed draws its own persona choices: change it to `build_runtime(&sim.world)`."
        );
      }
      setupGaps = buildSetupGapsReport(genesis, {
        // Relative to the sim crate: a cloned repo still resolves it, and no home path is committed.
        adapterPath: path.relative(outDir, resolved.path).split(path.sep).join("/"),
        flowsAuthored
      });
      setupGapsPath = path.join(outDir, SETUP_GAPS_FILENAME);
      await writeFile(setupGapsPath, renderSetupGapsJson(setupGaps), "utf8");
      writeSummary(renderSetupGapsSummary(setupGaps, setupGapsPath));
    }
    const invariantsPath = path.join(srcDir, "invariants.rs");
    const violationsPath = path.join(srcDir, "violations.rs");
    const invariantsAuthored = existsSync(invariantsPath) && !forceUserOwned;
    await writeIfFirst(invariantsPath, renderInvariants(), forceUserOwned);
    await writeIfFirst(violationsPath, renderViolations(), forceUserOwned);
    if (invariantsAuthored) {
      const unlinked = [
        ...(!(await readFile(invariantsPath, "utf8")).includes("semantics::check")
          ? ["`crate::semantics::check(sim)?;` at the start of `check` in src/invariants.rs"]
          : []),
        ...(!(await readFile(violationsPath, "utf8")).includes("semantics::firing_checks")
          ? ["the entries of `crate::semantics::firing_checks(sim)` in what `declare` returns in src/violations.rs"]
          : [])
      ];
      if (unlinked.length > 0) {
        warnings.push(
          `src/invariants.rs and src/violations.rs predate src/semantics.rs, so the adapter's [semantics] and Floor Invariants are not checked: add ${unlinked.join(" and ")}. Delete any copy of the generated semantic check those files still hold.`
        );
      }
    }
    // Pin the sim crate's toolchain so a case-study root that pins an older
    // channel (for its own program build) doesn't break the sim's edition2024
    // dependency tree via cargo's upward rust-toolchain.toml resolution.
    await writeIfFirst(path.join(outDir, "rust-toolchain.toml"), renderRustToolchain(), forceUserOwned);
    await writeIfFirst(path.join(srcDir, "types_ext.rs"), renderTypesExt(), forceUserOwned);
    await writeIfFirst(path.join(servicesDir, "mod.rs"), renderServicesMod(), forceUserOwned);
    await writeIfFirst(path.join(servicesDir, "oracle.rs"), renderOracleService(), forceUserOwned);
    await writeIfFirst(bootstrapManifestPath, renderBootstrapManifest(), forceUserOwned);
  }

  const flowsFile = path.join(srcDir, "flows.rs");
  const flowsSource = existsSync(flowsFile) ? await readFile(flowsFile, "utf8") : "";
  const unobserved = unobservedTriggers(resolved.adapter, idl, flowsSource);
  for (const { persona, condition, key } of unobserved.filter((entry) => entry.reason === "unread")) {
    warnings.push(
      `persona \`${persona}\`'s trigger \`${condition}\` compares \`${key}\`, which nothing observes, so the first flow it decides in fails: declare \`[observations.${key}] type = "uint", from = "<account>.<field>"\` in the adapter, or add \`.observe("${key}", ..)\` in flows.rs \`observe\``
    );
  }
  for (const { role, unbound } of partlyBoundObservations(resolved.adapter, idl)) {
    warnings.push(
      `an observation reads [accounts].${role}, which [[genesis.bindings]] give some actors but not ${unbound.map((id) => `\`${id}\``).join(", ")}: they read its export, which may be another actor's account; bind it for them too`
    );
  }
  for (const { role, actor, accounts } of ambiguouslyBoundObservations(resolved.adapter, idl)) {
    warnings.push(
      `\`${actor}\`'s instructions are sent different accounts for \`${role}\` (${accounts.map((entry) => `${entry.instruction}: ${entry.account}`).join(", ")}), so an observation that reads [accounts].${role} has no one account for \`${actor}\` and is unavailable at every decision: give the account \`${actor}\` should watch an [accounts] entry of its own, and name it in the \`account_entries\` of the instruction that takes it`
    );
  }
  for (const { instruction, slot, sent } of filledOptionalAccounts(idl, resolved.adapter)) {
    warnings.push(
      `\`${instruction}\` can do without \`${slot}\`, and the adapter does not declare it, so the sim sends ${sent} there: declare it under [accounts] if a call should send it, or add \`account_entries = {}\` to [instructions].${instruction} to leave it out`
    );
  }
  const notPassedOn = [...new Set(unobserved.filter((entry) => entry.reason === "flows_predates").map((entry) => `\`${entry.key}\``))];
  if (notPassedOn.length > 0) {
    warnings.push(
      `src/flows.rs predates declared_observations, so ${notPassedOn.join(", ")}, read from accounts for persona triggers, never reach the personas and the first flow fails: in guided_flow, write \`let declared = crate::executor::declared_observations(sim);\` and pass \`move |world, agent| { let builder = declared(world, agent); observe(world, agent, builder) }\` to drive_personas, with observe taking \`declared: riptide_sim::ObservationBuilder\` and returning \`declared.build()\``
    );
  }
  return {
    dir: outDir,
    manifestPath,
    bootstrapManifestPath,
    adapterPath: resolved.path,
    idlPath,
    setupGaps,
    setupGapsPath,
    floorInvariants: wireFloorInvariants(resolved.adapter),
    uncheckedInvariants: uncheckedInvariants(resolved.adapter, idl),
    warnings
  };
}

/**
 * Generate rewrites these files on every run. A crate from before they were
 * generated may hold the author's own file under one of the names: refuse
 * rather than overwrite it, before anything is written.
 */
/** The first line of every file generate rewrites starts with this. */
const GENERATED_MARKER = "// @generated by riptide sim generate";

/**
 * A preserved flows.rs that still builds tick 0 in `init` would set up a second
 * world beside the recipe's. Refuse it, naming the move.
 */
async function refuseFlowsInitWithRecipe(flowsPath: string): Promise<void> {
  if (!existsSync(flowsPath)) return;
  const source = await readFile(flowsPath, "utf8");
  if (!/\bpub\s+fn\s+init\s*\(/.test(source)) return;
  throw new SimGenerateError(
    "src/flows.rs defines flows::init, but this adapter's [genesis] recipe builds tick 0 in src/genesis.rs",
    "sim_adapter_invalid",
    "move the setup in flows::init into [[genesis.steps]], keep the rest in a `pub fn after_genesis(sim: &mut Simulation) -> Result<()>` in src/flows.rs, delete init, then rerun"
  );
}

async function refuseToOverwriteAuthoredFiles(srcDir: string, names: string[]): Promise<void> {
  for (const name of names) {
    const file = path.join(srcDir, name);
    if (!existsSync(file)) continue;
    const firstLine = (await readFile(file, "utf8")).split("\n", 1)[0] ?? "";
    if (firstLine.startsWith(GENERATED_MARKER)) continue;
    throw new SimGenerateError(
      `src/${name} exists and was not written by riptide sim generate, which now writes ${name} on every run and would overwrite it`,
      "sim_generated_file_collision",
      `rename src/${name} (move its code into flows.rs, which generate never overwrites), then rerun; or pass --force-generated to overwrite it`
    );
  }
}

async function writeIfFirst(filePath: string, content: string, force: boolean): Promise<void> {
  if (!force && existsSync(filePath)) return;
  await writeFile(filePath, content, "utf8");
}

export function renderRustToolchain(): string {
  return `[toolchain]
channel = "1.97.1"
`;
}

export function renderCargoToml(crateName: string, runtime: RuntimeCratePaths): string {
  return `[package]
name = "${sanitizeCrateName(crateName)}"
version = "0.1.0"
edition = "2021"
publish = false

[workspace]

[dependencies]
anyhow = "1.0"
borsh = { version = "1.6.1", features = ["derive"] }
riptide-sim = { path = ${JSON.stringify(runtime.simPath)} }
riptide-sim-macros = { path = ${JSON.stringify(runtime.macrosPath)} }
`;
}

export interface SimRuntimeSource {
  kind: "workspace" | "packaged";
  simDir: string;
  macrosDir: string;
  lockfilePath?: string;
}

export interface RuntimeCratePaths {
  simPath: string;
  macrosPath: string;
}

// Where the generated crate's riptide-sim / riptide-sim-macros dependencies
// come from. A source checkout (or an npm-linked CLI, which realpath-resolves
// back into it) wins and keeps live path deps so runtime edits are picked up
// without re-vendoring; otherwise the packaged CLI's bundled runtime under
// dist/sim-runtime is the source and gets copied next to the generated crate.
function resolveRuntimeSource(): SimRuntimeSource | undefined {
  return runtimeSourceFromRoots(monorepoRootFromModule(), cliPackageRootFromModule());
}

export function runtimeSourceFromRoots(
  workspaceRoot: string | undefined,
  packageRoot: string | undefined
): SimRuntimeSource | undefined {
  if (workspaceRoot && existsSync(path.join(workspaceRoot, "Cargo.toml"))) {
    const simDir = path.join(workspaceRoot, "riptide-sim");
    const macrosDir = path.join(workspaceRoot, "riptide-sim-macros");
    if (existsSync(path.join(simDir, "Cargo.toml")) && existsSync(path.join(macrosDir, "Cargo.toml"))) {
      const lockfilePath = path.join(workspaceRoot, "Cargo.lock");
      return {
        kind: "workspace",
        simDir,
        macrosDir,
        lockfilePath: existsSync(lockfilePath) ? lockfilePath : undefined
      };
    }
  }

  if (packageRoot) {
    const runtimeDir = path.join(packageRoot, "dist", "sim-runtime");
    const simDir = path.join(runtimeDir, "riptide-sim");
    const macrosDir = path.join(runtimeDir, "riptide-sim-macros");
    if (existsSync(path.join(simDir, "Cargo.toml")) && existsSync(path.join(macrosDir, "Cargo.toml"))) {
      const lockfilePath = path.join(runtimeDir, "Cargo.lock");
      return {
        kind: "packaged",
        simDir,
        macrosDir,
        lockfilePath: existsSync(lockfilePath) ? lockfilePath : undefined
      };
    }
  }

  return undefined;
}

// Packaged installs copy the runtime crates into <sim>/vendor/ so the crate
// is self-contained: it builds on any machine, can be committed and shared,
// and survives CLI upgrades that replace the npm package directory. The copy
// is refreshed on every full generate so it always matches the installed CLI.
export async function materializeRuntime(
  outDir: string,
  source: SimRuntimeSource
): Promise<RuntimeCratePaths> {
  if (source.kind === "workspace") {
    return { simPath: source.simDir, macrosPath: source.macrosDir };
  }
  const vendorDir = path.join(outDir, "vendor");
  await rm(vendorDir, { recursive: true, force: true });
  await mkdir(vendorDir, { recursive: true });
  await cp(source.simDir, path.join(vendorDir, "riptide-sim"), { recursive: true });
  await cp(source.macrosDir, path.join(vendorDir, "riptide-sim-macros"), { recursive: true });
  return { simPath: "vendor/riptide-sim", macrosPath: "vendor/riptide-sim-macros" };
}

async function copyRuntimeLockfile(outDir: string, source: SimRuntimeSource): Promise<void> {
  if (!source.lockfilePath) return;
  await copyFile(source.lockfilePath, path.join(outDir, "Cargo.lock"));
}

async function resolveAdapterForSim(
  cwd: string,
  adapterArg: string | undefined
): Promise<{ path: string; adapter: Adapter }> {
  if (!adapterArg || adapterArg.length === 0) {
    throw new Error("pass --adapter <path-or-name> to generate a guided simulation");
  }
  const loaded = await loadAdapter(adapterArg, { cwd });
  if (!loaded.ok) {
    throw new SimGenerateError(
      renderAdapterLoadError(loaded.error),
      loaded.error.kind === "not-found" ? "sim_adapter_not_found" : "sim_adapter_invalid",
      loaded.error.kind === "not-found"
        ? "pass an adapter under .riptide/adapters/ (run `riptide init --json` to scaffold one)"
        : "repair the adapter TOML named in the message, then rerun"
    );
  }
  return { path: loaded.value.resolved.path, adapter: loaded.value.adapter };
}

function sanitizeCrateName(value: string): string {
  return value
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/_/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

function renderAdapterLoadError(error: AdapterLoadError): string {
  switch (error.kind) {
    case "not-found":
      return `adapter ${error.arg} was not found`;
    case "read-failed":
      return `failed to read adapter ${error.path}: ${error.message}`;
    case "validation-failed":
      return `adapter ${error.path} is invalid: ${error.message}`;
  }
}
