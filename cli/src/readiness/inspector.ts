import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { parseToml } from "../toml.js";

import {
  AdapterSchema,
  isSupportedSemanticClass,
  validateAdapter,
} from "../schemas/adapter.js";
import { compareCodePoints } from "../compare.js";
import { crateInputsSha256, RUN_PROVENANCE_SCHEMA } from "../sim/provenance.js";

const execFileAsync = promisify(execFile);

export const READINESS_INSPECTION_SCHEMA_VERSION = "readiness-inspection.v1" as const;

export type ArtifactKind =
  | "anchor-toml"
  | "cargo-toml"
  | "package-json"
  | "program-source"
  | "idl"
  | "program-binary"
  | "test"
  | "migration"
  | "adapter"
  | "scenario"
  | "harness"
  | "run-collection"
  | "run"
  | "last-run"
  | "report"
  | "pack"
  | "manifest"
  | "guided-sim-manifest"
  | "replay"
  | "campaign-input"
  | "risk-surface"
  | "assessment";

export interface ReadinessArtifact {
  kind: ArtifactKind;
  path: string;
  relativePath: string;
}

export interface ReadinessProgramId {
  name: string;
  cluster: string;
  programId: string;
  sourcePath: string;
}

export interface ReadinessGitMetadata {
  isGitRepo: boolean;
  gitRoot?: string;
  remoteUrl?: string;
  branch?: string;
  commit?: string;
  dirty?: boolean;
}

export interface ReadinessRepoMetadata extends ReadinessGitMetadata {
  path: string;
  exists: boolean;
  isDirectory: boolean;
  stackMarkers: string[];
}

export interface ReadinessBuildInspection {
  anchorToml?: ReadinessArtifact;
  cargoToml?: ReadinessArtifact;
  cargoWorkspace: boolean;
  packageJson?: ReadinessArtifact;
  programSources: ReadinessArtifact[];
  idls: ReadinessArtifact[];
  programBinaries: ReadinessArtifact[];
  tests: ReadinessArtifact[];
  migrations: ReadinessArtifact[];
  programIds: ReadinessProgramId[];
}

export type AdapterValidationStatus = "valid" | "invalid" | "unreadable";

export interface ReadinessAdapterInspection {
  name: string;
  path: string;
  relativePath: string;
  validationStatus: AdapterValidationStatus;
  validationError?: string;
  protocol?: string;
  runtime?: string;
  programSo?: string;
  programSoPath?: string;
  programSoExists?: boolean;
  programId?: string;
  idlPath?: string;
  idlResolvedPath?: string;
  idlExists?: boolean;
  lineage: {
    idlSource?: string;
    idlSourcePath?: string;
    idlSourceExists?: boolean;
    generator?: string;
    inferredAssumptionCount: number;
    unsupportedFieldCount: number;
  };
  instructions: string[];
  actions: string[];
  accounts: string[];
  observations: string[];
  invariants: string[];
  semanticClass?: string;
  semanticClassSupported: boolean;
  semanticRoles: string[];
  derivedObservations: string[];
  expressionInvariants: string[];
  collections: string[];
  replayStateSource?: string;
  replayPackPath?: string;
  errorRegistry: {
    present: boolean;
    count: number;
  };
}

export type CoverageCheckStatus = "pass" | "warn" | "fail" | "missing";

export interface ReadinessRunScenarioInspection {
  name: string;
  status?: string;
  verdict?: string;
  confidence?: string;
  coverage?: string;
  invariantFireCount: number;
  artifactReadability: CoverageCheckStatus;
  stateMovement: CoverageCheckStatus;
  semanticsEvaluated: CoverageCheckStatus;
  simulationResultPath?: string;
  reportPath?: string;
}

export interface ReadinessRunCollectionInspection {
  path: string;
  relativePath: string;
  readable: boolean;
  parseError?: string;
  schemaVersion?: number;
  totalScenarios: number;
  statuses: string[];
  verdicts: string[];
  confidences: string[];
  coverages: string[];
  totalsByStatus: Record<string, number>;
  totalsByVerdict: Record<string, number>;
  totalsByCoverage: Record<string, number>;
  scenarios: ReadinessRunScenarioInspection[];
  evidencePaths: string[];
  hasArtifactReadability: boolean;
  hasStateMovement: boolean;
  hasSemanticsEvaluated: boolean;
}

export interface ReadinessLastRunInspection {
  path: string;
  relativePath: string;
  readable: boolean;
  parseError?: string;
  schemaVersion?: number;
  totalScenarios: number;
  statuses: string[];
}

export interface ReadinessHarnessInspection {
  path: string;
  relativePath: string;
  cargoToml?: ReadinessArtifact;
  rustToolchain?: ReadinessArtifact;
  readme?: ReadinessArtifact;
  sourceEntrypoints: ReadinessArtifact[];
}

export interface ReadinessRiptideInspection {
  present: boolean;
  path?: string;
  adapters: ReadinessAdapterInspection[];
  scenarios: ReadinessArtifact[];
  harnesses: ReadinessHarnessInspection[];
  runCollections: ReadinessRunCollectionInspection[];
  lastRun?: ReadinessLastRunInspection;
  reports: ReadinessArtifact[];
  packs: ReadinessArtifact[];
  manifests: ReadinessArtifact[];
  guidedSimManifests: ReadinessArtifact[];
  replays: ReadinessArtifact[];
  runs: ReadinessArtifact[];
  campaignInputs: ReadinessArtifact[];
  /** Sim crates `riptide sim generate` wrote under `.riptide/`, with what they were generated from. */
  simCrates: ReadinessSimCrateInspection[];
  /** `risk-surface.json` files `riptide sim surface` wrote under `.riptide/`, up to {@link PIPELINE_OUTPUT_MAX_DEPTH} directories deep. */
  riskSurfaces: ReadinessRiskSurfaceInspection[];
  /** `assessment.json` files `riptide assess` wrote under `.riptide/`, up to {@link PIPELINE_OUTPUT_MAX_DEPTH} directories deep. */
  assessments: ReadinessAssessmentInspection[];
}

export interface ReadinessTimedFile {
  relativePath: string;
  mtimeMs: number;
}

export interface ReadinessSimCrateInspection extends ReadinessArtifact {
  /** When `sim generate` last ran: the time of its always-rewritten `src/types.rs`. */
  generatedAtMs?: number;
  /** The adapter `setup-gaps.json` says the crate was generated from. */
  adapterRelativePath?: string;
  /** That adapter and the program and IDL it names: a change to any makes the crate stale. */
  generatorInputs: ReadinessTimedFile[];
  /** The newest file the sweep compiles (manifests and `src/**`, generated or authored). */
  newestSource?: ReadinessTimedFile;
  /** {@link crateInputsSha256} of the crate now: a surface counts only if its run had the same. */
  inputsSha256: string;
}

export interface ReadinessRiskSurfaceInspection extends ReadinessArtifact {
  mtimeMs: number;
  sha256: string;
  /** sha256 of the `campaign-summary.json` beside it, when there is one. */
  summarySha256?: string;
  /** Root-relative directory of the sim crate whose sweep built it, when its summary names one. */
  simCrateDir?: string;
  /** Flows per iteration of the sweep behind it, so a rerun repeats it. */
  flowsPerIteration?: number;
  /**
   * What `sim surface` verified the run came from, read from the summary, and
   * whether the files still agree: absent for a surface built before
   * summaries carried it, which never counts as current.
   */
  provenance?: {
    inputsSha256: string;
    /** False when the surface bytes differ from the hash its summary recorded. */
    surfaceMatchesSummary: boolean;
    /** The first program the run loaded whose `.so` no longer hashes the same (root-relative), if any. */
    changedProgram?: string;
    /** True when the run's runtime did not record the programs it loaded (from before runs recorded them). */
    noPrograms: boolean;
  };
}

export interface ReadinessAssessmentInspection extends ReadinessArtifact {
  /** `reproduction.hashes.surface_sha256`: the bytes of the surface it was built from. */
  surfaceSha256?: string;
  /** `reproduction.hashes.summary_sha256`: the bytes of the summary beside that surface. */
  summarySha256?: string;
}

export interface ReadinessInspection {
  schemaVersion: typeof READINESS_INSPECTION_SCHEMA_VERSION;
  inputPath: string;
  rootPath: string;
  repo: ReadinessRepoMetadata;
  build: ReadinessBuildInspection;
  riptide: ReadinessRiptideInspection;
  warnings: string[];
}

interface InspectionTarget {
  inputPath: string;
  rootPath: string;
  riptidePath?: string;
  exists: boolean;
  isDirectory: boolean;
}

interface FoundPath {
  path: string;
  direntName: string;
}

interface FileSearchOptions {
  maxDepth: number;
  skipDirs?: ReadonlySet<string>;
  include: (filePath: string, basename: string) => boolean;
}

export interface InspectReadinessWorkspaceOptions {
  /**
   * Test seam for repo metadata. Production uses local git commands only;
   * no network operations are performed.
   */
  git?: {
    enabled?: boolean;
  };
  /**
   * Single-repo readiness can inspect local build outputs as support
   * evidence. Corpus readiness disables this so generated-heavy target/
   * trees are not traversed while building launch matrices.
   */
  includeTargetArtifacts?: boolean;
  /**
   * Full adapter validation may read declared IDL lineage. Corpus readiness
   * keeps adapter checks schema-only so generated target/ paths are not opened.
   */
  validateAdapters?: boolean;
}

export async function inspectReadinessWorkspace(
  inputPath: string,
  options: InspectReadinessWorkspaceOptions = {}
): Promise<ReadinessInspection> {
  const target = await resolveInspectionTarget(inputPath);
  const repo = await inspectRepoMetadata(target, options);
  const build = await inspectBuildArtifacts(target.rootPath, options);
  const riptide = await inspectRiptideWorkspace(target.rootPath, target.riptidePath, options);

  return {
    schemaVersion: READINESS_INSPECTION_SCHEMA_VERSION,
    inputPath: target.inputPath,
    rootPath: target.rootPath,
    repo: {
      ...repo,
      stackMarkers: stackMarkers(build, riptide),
    },
    build,
    riptide,
    warnings: [],
  };
}

async function resolveInspectionTarget(inputPath: string): Promise<InspectionTarget> {
  const absoluteInput = path.resolve(inputPath);
  const inputStats = await safeStat(absoluteInput);
  const exists = inputStats !== null;
  const isDirectory = inputStats?.isDirectory() === true;

  if (isDirectory && path.basename(absoluteInput) === ".riptide") {
    return {
      inputPath: absoluteInput,
      rootPath: path.dirname(absoluteInput),
      riptidePath: absoluteInput,
      exists,
      isDirectory,
    };
  }

  const rootPath = exists ? (isDirectory ? absoluteInput : path.dirname(absoluteInput)) : absoluteInput;
  const candidateRiptidePath = path.join(rootPath, ".riptide");
  return {
    inputPath: absoluteInput,
    rootPath,
    riptidePath: existsSync(candidateRiptidePath) ? candidateRiptidePath : undefined,
    exists,
    isDirectory,
  };
}

async function inspectRepoMetadata(
  target: InspectionTarget,
  options: InspectReadinessWorkspaceOptions
): Promise<ReadinessRepoMetadata> {
  const git =
    options.git?.enabled === false
      ? { isGitRepo: false as const }
      : await inspectGitMetadata(target.rootPath);

  return {
    path: target.rootPath,
    exists: target.exists,
    isDirectory: target.isDirectory,
    stackMarkers: [],
    ...git,
  };
}

async function inspectGitMetadata(rootPath: string): Promise<ReadinessGitMetadata> {
  const gitRoot = await gitOutput(rootPath, ["rev-parse", "--show-toplevel"]);
  if (!gitRoot) {
    return { isGitRepo: false };
  }

  const [remoteUrl, branch, commit, status] = await Promise.all([
    gitOutput(rootPath, ["config", "--get", "remote.origin.url"]),
    gitOutput(rootPath, ["rev-parse", "--abbrev-ref", "HEAD"]),
    gitOutput(rootPath, ["rev-parse", "HEAD"]),
    gitOutput(rootPath, ["status", "--short"]),
  ]);

  return {
    isGitRepo: true,
    gitRoot,
    ...(remoteUrl ? { remoteUrl } : {}),
    ...(branch ? { branch } : {}),
    ...(commit ? { commit } : {}),
    dirty: (status ?? "").trim().length > 0,
  };
}

async function gitOutput(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const result = await execFileAsync("git", ["-C", cwd, ...args], {
      timeout: 2_000,
      maxBuffer: 1024 * 1024,
    });
    const stdout = result.stdout;
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

async function inspectBuildArtifacts(
  rootPath: string,
  options: InspectReadinessWorkspaceOptions
): Promise<ReadinessBuildInspection> {
  const anchorTomlPath = path.join(rootPath, "Anchor.toml");
  const cargoTomlPath = path.join(rootPath, "Cargo.toml");
  const packageJsonPath = path.join(rootPath, "package.json");
  const riptideIdlDir = path.join(rootPath, ".riptide", "idl");
  const fixturesIdlDir = path.join(rootPath, "fixtures", "idls");
  const localIdlDir = path.join(rootPath, "idls");
  const includeTargetArtifacts = options.includeTargetArtifacts !== false;
  const idlDirs = [
    ...(includeTargetArtifacts ? [path.join(rootPath, "target", "idl")] : []),
    riptideIdlDir,
    fixturesIdlDir,
    localIdlDir,
  ];

  const [programSources, idls, programBinaries, tests, migrations, programIds, cargoWorkspace] =
    await Promise.all([
      findFiles(path.join(rootPath, "programs"), {
        maxDepth: 4,
        skipDirs: DEFAULT_SKIP_DIRS,
        include: (filePath, basename) => basename.endsWith(".rs") && filePath.includes(`${path.sep}src${path.sep}`),
      }),
      findAcrossDirs(idlDirs, {
        maxDepth: 2,
        skipDirs: DEFAULT_SKIP_DIRS,
        include: (_filePath, basename) => basename.endsWith(".json"),
      }),
      includeTargetArtifacts
        ? findFiles(path.join(rootPath, "target", "deploy"), {
            maxDepth: 1,
            skipDirs: DEFAULT_SKIP_DIRS,
            include: (_filePath, basename) => basename.endsWith(".so"),
          })
        : Promise.resolve([]),
      findFiles(path.join(rootPath, "tests"), {
        maxDepth: 3,
        skipDirs: DEFAULT_SKIP_DIRS,
        include: (_filePath, basename) =>
          [".ts", ".tsx", ".js", ".mjs", ".rs"].some((ext) => basename.endsWith(ext)),
      }),
      findFiles(path.join(rootPath, "migrations"), {
        maxDepth: 2,
        skipDirs: DEFAULT_SKIP_DIRS,
        include: (_filePath, basename) =>
          [".ts", ".tsx", ".js", ".mjs", ".rs"].some((ext) => basename.endsWith(ext)),
      }),
      readAnchorProgramIds(anchorTomlPath),
      cargoTomlHasWorkspace(cargoTomlPath),
    ]);

  return {
    ...(existsSync(anchorTomlPath)
      ? { anchorToml: artifact("anchor-toml", anchorTomlPath, rootPath) }
      : {}),
    ...(existsSync(cargoTomlPath)
      ? { cargoToml: artifact("cargo-toml", cargoTomlPath, rootPath) }
      : {}),
    cargoWorkspace,
    ...(existsSync(packageJsonPath)
      ? { packageJson: artifact("package-json", packageJsonPath, rootPath) }
      : {}),
    programSources: programSources.map((entry) => artifact("program-source", entry.path, rootPath)),
    idls: idls.map((entry) => artifact("idl", entry.path, rootPath)),
    programBinaries: programBinaries.map((entry) => artifact("program-binary", entry.path, rootPath)),
    tests: tests.map((entry) => artifact("test", entry.path, rootPath)),
    migrations: migrations.map((entry) => artifact("migration", entry.path, rootPath)),
    programIds,
  };
}

async function readAnchorProgramIds(anchorTomlPath: string): Promise<ReadinessProgramId[]> {
  if (!existsSync(anchorTomlPath)) return [];
  try {
    const parsed = parseToml(await readFile(anchorTomlPath, "utf8"), anchorTomlPath);
    const root = asRecord(parsed);
    const programs = root ? asRecord(root["programs"]) : null;
    if (!programs) return [];
    const rows: ReadinessProgramId[] = [];
    for (const [cluster, value] of Object.entries(programs).sort(compareEntries)) {
      const table = asRecord(value);
      if (!table) continue;
      for (const [name, programId] of Object.entries(table).sort(compareEntries)) {
        if (typeof programId === "string" && programId.trim().length > 0) {
          rows.push({
            name,
            cluster,
            programId,
            sourcePath: anchorTomlPath,
          });
        }
      }
    }
    return rows;
  } catch {
    return [];
  }
}

async function cargoTomlHasWorkspace(cargoTomlPath: string): Promise<boolean> {
  if (!existsSync(cargoTomlPath)) return false;
  try {
    const parsed = parseToml(await readFile(cargoTomlPath, "utf8"), cargoTomlPath);
    const root = asRecord(parsed);
    return root !== null && asRecord(root["workspace"]) !== null;
  } catch {
    return false;
  }
}

async function inspectRiptideWorkspace(
  rootPath: string,
  riptidePath: string | undefined,
  options: InspectReadinessWorkspaceOptions
): Promise<ReadinessRiptideInspection> {
  if (!riptidePath || !existsSync(riptidePath)) {
    return emptyRiptideInspection();
  }

  const [
    adapters,
    scenarios,
    harnesses,
    runCollections,
    lastRun,
    reports,
    packs,
    manifests,
    guidedSimManifests,
    replays,
    runs,
    campaignInputs,
    riskSurfaces,
    assessments,
  ] = await Promise.all([
    inspectAdapters(rootPath, path.join(riptidePath, "adapters"), options),
    inspectScenarioArtifacts(rootPath, path.join(riptidePath, "scenarios")),
    inspectHarnesses(rootPath, riptidePath),
    inspectRunCollections(rootPath, riptidePath),
    inspectLastRun(rootPath, path.join(riptidePath, "last-run.json")),
    inspectReportArtifacts(rootPath, riptidePath),
    inspectPackArtifacts(rootPath, riptidePath),
    inspectManifestArtifacts(rootPath, riptidePath),
    inspectGuidedSimManifests(rootPath, riptidePath),
    inspectReplayArtifacts(rootPath, riptidePath),
    inspectRunDirectories(rootPath, path.join(riptidePath, "runs")),
    inspectCampaignInputs(rootPath, riptidePath),
    inspectRiskSurfaces(rootPath, riptidePath),
    inspectAssessments(rootPath, riptidePath),
  ]);
  const simCrates = await inspectSimCrates(rootPath, guidedSimManifests);

  return {
    present: true,
    path: riptidePath,
    adapters,
    scenarios,
    harnesses,
    runCollections,
    ...(lastRun ? { lastRun } : {}),
    reports,
    packs,
    manifests,
    guidedSimManifests,
    replays,
    runs,
    campaignInputs,
    simCrates,
    riskSurfaces,
    assessments,
  };
}

function emptyRiptideInspection(): ReadinessRiptideInspection {
  return {
    present: false,
    adapters: [],
    scenarios: [],
    harnesses: [],
    runCollections: [],
    reports: [],
    packs: [],
    manifests: [],
    guidedSimManifests: [],
    replays: [],
    runs: [],
    campaignInputs: [],
    simCrates: [],
    riskSurfaces: [],
    assessments: [],
  };
}

async function inspectAdapters(
  rootPath: string,
  adaptersDir: string,
  options: InspectReadinessWorkspaceOptions
): Promise<ReadinessAdapterInspection[]> {
  const files = await findFiles(adaptersDir, {
    maxDepth: 1,
    include: (_filePath, basename) => basename.endsWith(".toml"),
  });
  const adapters = await Promise.all(
    files.map((entry) => inspectAdapter(rootPath, entry.path, options))
  );
  return adapters.sort((left, right) => compareCodePoints(left.relativePath, right.relativePath));
}

async function inspectAdapter(
  rootPath: string,
  adapterPath: string,
  options: InspectReadinessWorkspaceOptions
): Promise<ReadinessAdapterInspection> {
  const name = path.basename(adapterPath, ".toml");
  let raw: string;
  try {
    raw = await readFile(adapterPath, "utf8");
  } catch (err) {
    return {
      name,
      path: adapterPath,
      relativePath: relativeToRoot(rootPath, adapterPath),
      validationStatus: "unreadable",
      validationError: errorMessage(err),
      lineage: { inferredAssumptionCount: 0, unsupportedFieldCount: 0 },
      instructions: [],
      actions: [],
      accounts: [],
      observations: [],
      invariants: [],
      semanticClassSupported: false,
      semanticRoles: [],
      derivedObservations: [],
      expressionInvariants: [],
      collections: [],
      errorRegistry: { present: false, count: 0 },
    };
  }

  let parsed: unknown;
  let validationStatus: AdapterValidationStatus = "valid";
  let validationError: string | undefined;
  try {
    parsed = parseToml(raw, adapterPath);
    validateAdapterForInspection(parsed, adapterPath, options);
  } catch (err) {
    validationStatus = "invalid";
    validationError = errorMessage(err);
    if (parsed === undefined) parsed = {};
  }

  return summarizeAdapter(rootPath, adapterPath, name, parsed, validationStatus, validationError, options);
}

function validateAdapterForInspection(
  parsed: unknown,
  adapterPath: string,
  options: InspectReadinessWorkspaceOptions
): void {
  if (options.validateAdapters !== false) {
    validateAdapter(parsed, adapterPath);
    return;
  }

  const result = AdapterSchema.safeParse(parsed);
  if (!result.success) {
    const first = result.error.issues[0];
    const key = first?.path.join(".") ?? "";
    throw new Error(
      `${adapterPath}: \`${key || "(root)"}\`: ${first?.message ?? "adapter schema validation failed"}`
    );
  }
}

function summarizeAdapter(
  rootPath: string,
  adapterPath: string,
  name: string,
  raw: unknown,
  validationStatus: AdapterValidationStatus,
  validationError: string | undefined,
  options: InspectReadinessWorkspaceOptions
): ReadinessAdapterInspection {
  const root = asRecord(raw) ?? {};
  const instructions = asRecord(root["instructions"]) ?? {};
  const actionsTable = asRecord(root["actions"]) ?? {};
  const accounts = asRecord(root["accounts"]) ?? {};
  const observations = asRecord(root["observations"]) ?? {};
  const stateMapping = asRecord(root["state_mapping"]) ?? {};
  const semantics = asRecord(root["semantics"]) ?? {};
  const semanticRoles = asRecord(semantics["roles"]) ?? {};
  const derived = asRecord(semantics["derived"]) ?? {};
  const collections = asRecord(semantics["collections"]) ?? {};
  const replay = asRecord(semantics["replay"]) ?? {};
  const semanticInvariantRows = readArray(semantics["invariants"]);
  const legacyInvariantRows = readArray(root["invariants"]);
  const errors = readArray(root["errors"]);
  const lineage = asRecord(root["lineage"]) ?? {};

  const programSo = readString(root["program_so"]);
  const idlPath = readString(root["idl_path"]);
  const idlSource = readString(lineage["idl_source"]);
  const programSoResolved =
    programSo && shouldResolveDeclaredPath(programSo, options)
      ? resolveDeclaredPath(rootPath, adapterPath, programSo)
      : undefined;
  const idlResolved =
    idlPath && shouldResolveDeclaredPath(idlPath, options)
      ? resolveDeclaredPath(rootPath, adapterPath, idlPath)
      : undefined;
  const idlSourceResolved =
    idlSource && shouldResolveDeclaredPath(idlSource, options)
      ? resolveDeclaredPath(rootPath, adapterPath, idlSource)
      : undefined;
  const programSoInspectable = inspectableDeclaredPath(rootPath, programSoResolved, options);
  const idlInspectable = inspectableDeclaredPath(rootPath, idlResolved, options);
  const idlSourceInspectable = inspectableDeclaredPath(rootPath, idlSourceResolved, options);
  const semanticClass = readString(semantics["class"]);
  const instructionActions = Object.values(instructions)
    .map((value) => readString(asRecord(value)?.["action"]))
    .filter(isString);
  const stateMappingObservations = Object.values(stateMapping).filter(isString);

  const expressionInvariantNames = semanticInvariantRows
    .map((value, index) => readString(asRecord(value)?.["name"]) ?? `semantic-invariant-${index}`)
    .sort(compareCodePoints);
  const legacyInvariantNames = legacyInvariantRows
    .map((value, index) => readString(asRecord(value)?.["name"]) ?? `invariant-${index}`)
    .sort(compareCodePoints);

  return {
    name,
    path: adapterPath,
    relativePath: relativeToRoot(rootPath, adapterPath),
    validationStatus,
    ...(validationError ? { validationError } : {}),
    ...(readString(root["protocol"]) ? { protocol: readString(root["protocol"]) } : {}),
    ...(inferRuntime(root) ? { runtime: inferRuntime(root) } : {}),
    ...(programSo ? { programSo } : {}),
    ...(programSoInspectable ? { programSoPath: programSoInspectable } : {}),
    ...(programSoInspectable ? { programSoExists: existsSync(programSoInspectable) } : {}),
    ...(readString(root["program_id"]) ? { programId: readString(root["program_id"]) } : {}),
    ...(idlPath ? { idlPath } : {}),
    ...(idlInspectable ? { idlResolvedPath: idlInspectable } : {}),
    ...(idlInspectable ? { idlExists: existsSync(idlInspectable) } : {}),
    lineage: {
      ...(idlSource ? { idlSource } : {}),
      ...(idlSourceInspectable ? { idlSourcePath: idlSourceInspectable } : {}),
      ...(idlSourceInspectable ? { idlSourceExists: existsSync(idlSourceInspectable) } : {}),
      ...(readString(lineage["generator"]) ? { generator: readString(lineage["generator"]) } : {}),
      inferredAssumptionCount: readArray(lineage["inferred_assumptions"]).length,
      unsupportedFieldCount: readArray(lineage["unsupported_fields"]).length,
    },
    instructions: Object.keys(instructions).sort(compareCodePoints),
    actions: uniqueSorted([...Object.keys(actionsTable), ...instructionActions]),
    accounts: Object.keys(accounts).sort(compareCodePoints),
    observations: uniqueSorted([...Object.keys(observations), ...stateMappingObservations]),
    invariants: uniqueSorted([...legacyInvariantNames, ...expressionInvariantNames]),
    ...(semanticClass ? { semanticClass } : {}),
    semanticClassSupported: semanticClass !== undefined && isSupportedSemanticClass(semanticClass),
    semanticRoles: Object.keys(semanticRoles).sort(compareCodePoints),
    derivedObservations: Object.keys(derived).sort(compareCodePoints),
    expressionInvariants: expressionInvariantNames,
    collections: Object.keys(collections).sort(compareCodePoints),
    ...(readString(replay["state_source"]) ? { replayStateSource: readString(replay["state_source"]) } : {}),
    ...(readString(replay["pack_path"]) ? { replayPackPath: readString(replay["pack_path"]) } : {}),
    errorRegistry: {
      present: errors.length > 0,
      count: errors.length,
    },
  };
}

function inferRuntime(root: Record<string, unknown>): string | undefined {
  const programSo = readString(root["program_so"]);
  const idlPath = readString(root["idl_path"]);
  if (programSo && idlPath) return "generic";
  return readString(root["protocol"]);
}

async function inspectScenarioArtifacts(
  rootPath: string,
  scenariosDir: string
): Promise<ReadinessArtifact[]> {
  const files = await findFiles(scenariosDir, {
    maxDepth: 5,
    skipDirs: DEFAULT_SKIP_DIRS,
    include: (_filePath, basename) =>
      [".toml", ".json", ".yaml", ".yml"].some((ext) => basename.endsWith(ext)),
  });
  return files.map((entry) => artifact("scenario", entry.path, rootPath));
}

async function inspectHarnesses(
  rootPath: string,
  riptidePath: string
): Promise<ReadinessHarnessInspection[]> {
  const harnessDir = path.join(riptidePath, "harness");
  if (!existsSync(harnessDir)) return [];
  const sourceEntrypoints = await findFiles(path.join(harnessDir, "src"), {
    maxDepth: 2,
    skipDirs: DEFAULT_SKIP_DIRS,
    include: (_filePath, basename) => basename.endsWith(".rs"),
  });
  const cargoToml = path.join(harnessDir, "Cargo.toml");
  const rustToolchain = path.join(harnessDir, "rust-toolchain.toml");
  const readme = path.join(harnessDir, "README.md");
  return [
    {
      path: harnessDir,
      relativePath: relativeToRoot(rootPath, harnessDir),
      ...(existsSync(cargoToml) ? { cargoToml: artifact("harness", cargoToml, rootPath) } : {}),
      ...(existsSync(rustToolchain)
        ? { rustToolchain: artifact("harness", rustToolchain, rootPath) }
        : {}),
      ...(existsSync(readme) ? { readme: artifact("harness", readme, rootPath) } : {}),
      sourceEntrypoints: sourceEntrypoints.map((entry) => artifact("harness", entry.path, rootPath)),
    },
  ];
}

async function inspectRunCollections(
  rootPath: string,
  riptidePath: string
): Promise<ReadinessRunCollectionInspection[]> {
  const candidates = uniqueSorted([
    path.join(riptidePath, "run-collection.json"),
    ...(
      await findFiles(path.join(riptidePath, "runs"), {
        maxDepth: 5,
        skipDirs: DEFAULT_SKIP_DIRS,
        include: (_filePath, basename) => basename === "run-collection.json",
      })
    ).map((entry) => entry.path),
  ]).filter((candidate) => existsSync(candidate));

  const collections = await Promise.all(
    candidates.map((candidate) => inspectRunCollection(rootPath, candidate))
  );
  return collections.sort((left, right) => compareCodePoints(left.relativePath, right.relativePath));
}

async function inspectRunCollection(
  rootPath: string,
  collectionPath: string
): Promise<ReadinessRunCollectionInspection> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(collectionPath, "utf8"));
  } catch (err) {
    return {
      path: collectionPath,
      relativePath: relativeToRoot(rootPath, collectionPath),
      readable: false,
      parseError: errorMessage(err),
      totalScenarios: 0,
      statuses: [],
      verdicts: [],
      confidences: [],
      coverages: [],
      totalsByStatus: {},
      totalsByVerdict: {},
      totalsByCoverage: {},
      scenarios: [],
      evidencePaths: [],
      hasArtifactReadability: false,
      hasStateMovement: false,
      hasSemanticsEvaluated: false,
    };
  }

  const root = asRecord(parsed) ?? {};
  const scenarioRows = readArray(root["scenarios"]);
  const scenarios = scenarioRows.map((value, index) =>
    summarizeRunScenario(value, index)
  );
  const evidencePaths = uniqueSorted(
    scenarios.flatMap((scenario) => [
      ...(scenario.simulationResultPath ? [scenario.simulationResultPath] : []),
      ...(scenario.reportPath ? [scenario.reportPath] : []),
    ])
  );

  return {
    path: collectionPath,
    relativePath: relativeToRoot(rootPath, collectionPath),
    readable: true,
    ...(readNumber(root["schema_version"]) !== undefined
      ? { schemaVersion: readNumber(root["schema_version"]) }
      : {}),
    totalScenarios: readNumber(root["total_scenarios"]) ?? scenarios.length,
    statuses: uniqueSorted(scenarios.map((scenario) => scenario.status).filter(isString)),
    verdicts: uniqueSorted(scenarios.map((scenario) => scenario.verdict).filter(isString)),
    confidences: uniqueSorted(scenarios.map((scenario) => scenario.confidence).filter(isString)),
    coverages: uniqueSorted(scenarios.map((scenario) => scenario.coverage).filter(isString)),
    totalsByStatus: readNumberRecord(root["totals_by_status"]),
    totalsByVerdict: readNumberRecord(root["totals_by_verdict"]),
    totalsByCoverage: readNumberRecord(root["totals_by_coverage"]),
    scenarios: scenarios.sort((left, right) => compareCodePoints(left.name, right.name)),
    evidencePaths,
    hasArtifactReadability: scenarios.some((scenario) => scenario.artifactReadability === "pass"),
    hasStateMovement: scenarios.some((scenario) => scenario.stateMovement === "pass"),
    hasSemanticsEvaluated: scenarios.some((scenario) => scenario.semanticsEvaluated === "pass"),
  };
}

function summarizeRunScenario(raw: unknown, index: number): ReadinessRunScenarioInspection {
  const scenario = asRecord(raw) ?? {};
  const interpretation = asRecord(scenario["interpretation"]) ?? {};
  const checks = [
    ...readArray(interpretation["coverage_checks"]),
    ...readArray(scenario["coverage_checks"]),
  ];
  return {
    name: readString(scenario["name"]) ?? `scenario-${index}`,
    ...(readString(scenario["status"]) ? { status: readString(scenario["status"]) } : {}),
    ...(readString(interpretation["verdict"]) ? { verdict: readString(interpretation["verdict"]) } : {}),
    ...(readString(interpretation["confidence"])
      ? { confidence: readString(interpretation["confidence"]) }
      : {}),
    ...(readString(interpretation["coverage"]) ? { coverage: readString(interpretation["coverage"]) } : {}),
    invariantFireCount: readNumber(scenario["invariant_fire_count"]) ?? readArray(scenario["invariant_fires"]).length,
    artifactReadability: coverageStatus(checks, "artifact_readability"),
    stateMovement: coverageStatus(checks, "state_movement"),
    semanticsEvaluated: coverageStatus(checks, "semantics_evaluated"),
    ...(readString(scenario["simulation_result_path"])
      ? { simulationResultPath: readString(scenario["simulation_result_path"]) }
      : {}),
    ...(readString(scenario["report_path"]) ? { reportPath: readString(scenario["report_path"]) } : {}),
  };
}

function coverageStatus(checks: unknown[], name: string): CoverageCheckStatus {
  for (const check of checks) {
    const record = asRecord(check);
    if (!record) continue;
    if (readString(record["name"]) !== name) continue;
    const status = readString(record["status"]);
    if (status === "pass" || status === "warn" || status === "fail") return status;
  }
  return "missing";
}

async function inspectLastRun(
  rootPath: string,
  lastRunPath: string
): Promise<ReadinessLastRunInspection | undefined> {
  if (!existsSync(lastRunPath)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(lastRunPath, "utf8"));
  } catch (err) {
    return {
      path: lastRunPath,
      relativePath: relativeToRoot(rootPath, lastRunPath),
      readable: false,
      parseError: errorMessage(err),
      totalScenarios: 0,
      statuses: [],
    };
  }
  const root = asRecord(parsed) ?? {};
  const scenarios = readArray(root["scenarios"]);
  const statuses = uniqueSorted(
    scenarios.map((scenario) => readString(asRecord(scenario)?.["status"])).filter(isString)
  );
  return {
    path: lastRunPath,
    relativePath: relativeToRoot(rootPath, lastRunPath),
    readable: true,
    ...(readNumber(root["schema_version"]) !== undefined
      ? { schemaVersion: readNumber(root["schema_version"]) }
      : {}),
    totalScenarios: scenarios.length,
    statuses,
  };
}

async function inspectReportArtifacts(
  rootPath: string,
  riptidePath: string
): Promise<ReadinessArtifact[]> {
  const files = await findFiles(riptidePath, {
    maxDepth: 5,
    skipDirs: new Set([...DEFAULT_SKIP_DIRS, "harness"]),
    include: (_filePath, basename) =>
      basename === "report.md" || basename === "sweep-report.md" || basename.endsWith(".report.md"),
  });
  return files.map((entry) => artifact("report", entry.path, rootPath));
}

async function inspectPackArtifacts(
  rootPath: string,
  riptidePath: string
): Promise<ReadinessArtifact[]> {
  const files = await findAcrossDirs([path.join(riptidePath, "pack"), path.join(riptidePath, "packs")], {
    maxDepth: 3,
    skipDirs: DEFAULT_SKIP_DIRS,
    include: (_filePath, basename) => basename === "manifest.json",
  });
  return files.map((entry) => artifact("pack", entry.path, rootPath));
}

async function inspectManifestArtifacts(
  rootPath: string,
  riptidePath: string
): Promise<ReadinessArtifact[]> {
  const files = await findFiles(riptidePath, {
    maxDepth: 4,
    skipDirs: new Set([...DEFAULT_SKIP_DIRS, "harness"]),
    include: (_filePath, basename) =>
      basename === "manifest.json" ||
      basename === "run-manifest.json",
  });
  return files.map((entry) => artifact("manifest", entry.path, rootPath));
}

async function inspectGuidedSimManifests(
  rootPath: string,
  riptidePath: string
): Promise<ReadinessArtifact[]> {
  // Anywhere under .riptide/, so a crate generated with `--dir` is found too;
  // a sim crate is a Riptide.toml beside a Cargo.toml.
  const files = await findFiles(riptidePath, {
    maxDepth: PIPELINE_OUTPUT_MAX_DEPTH,
    skipDirs: DEFAULT_SKIP_DIRS,
    include: (filePath, basename) =>
      basename === "Riptide.toml" && existsSync(path.join(path.dirname(filePath), "Cargo.toml")),
  });
  return files.map((entry) => artifact("guided-sim-manifest", entry.path, rootPath));
}

async function inspectReplayArtifacts(
  rootPath: string,
  riptidePath: string
): Promise<ReadinessArtifact[]> {
  const files = await findFiles(path.join(riptidePath, "replays"), {
    maxDepth: 4,
    skipDirs: DEFAULT_SKIP_DIRS,
    include: (_filePath, basename) =>
      [".json", ".toml", ".md"].some((ext) => basename.endsWith(ext)),
  });
  return files.map((entry) => artifact("replay", entry.path, rootPath));
}

async function inspectRunDirectories(rootPath: string, runsDir: string): Promise<ReadinessArtifact[]> {
  const files = await findFiles(runsDir, {
    maxDepth: 4,
    skipDirs: DEFAULT_SKIP_DIRS,
    include: (_filePath, basename) =>
      basename === "simulation-result.json" ||
      basename === "run-config.json" ||
      basename === "sweep-summary.json",
  });
  return files.map((entry) => artifact("run", entry.path, rootPath));
}

async function inspectCampaignInputs(
  rootPath: string,
  riptidePath: string
): Promise<ReadinessArtifact[]> {
  const files = await findAcrossDirs([riptidePath, path.join(riptidePath, "campaigns")], {
    maxDepth: 2,
    skipDirs: DEFAULT_SKIP_DIRS,
    include: (_filePath, basename) =>
      basename === "campaign.toml" ||
      basename === "campaign.json" ||
      basename.endsWith(".campaign.toml") ||
      basename.endsWith(".campaign.json"),
  });
  return files.map((entry) => artifact("campaign-input", entry.path, rootPath));
}

function stackMarkers(
  build: ReadinessBuildInspection,
  riptide: ReadinessRiptideInspection
): string[] {
  const markers = new Set<string>();
  if (build.anchorToml) markers.add("anchor");
  if (build.cargoToml) markers.add(build.cargoWorkspace ? "rust-workspace" : "rust-crate");
  if (build.packageJson) markers.add("node");
  if (build.programSources.length > 0) markers.add("solana-program-sources");
  if (build.idls.length > 0) markers.add("idl-artifacts");
  if (build.programBinaries.length > 0) markers.add("sbf-program-binaries");
  if (build.tests.length > 0) markers.add("tests");
  if (build.migrations.length > 0) markers.add("anchor-migrations");
  if (riptide.present) markers.add("riptide-workspace");
  if (riptide.adapters.length > 0) markers.add("riptide-adapters");
  if (riptide.runCollections.length > 0) markers.add("riptide-run-evidence");
  if (riptide.guidedSimManifests.length > 0) markers.add("riptide-sim-crate");
  return [...markers].sort(compareCodePoints);
}

async function findAcrossDirs(
  dirs: string[],
  options: FileSearchOptions
): Promise<FoundPath[]> {
  const found = (
    await Promise.all(dirs.map((dir) => findFiles(dir, options)))
  ).flat();
  const byPath = new Map<string, FoundPath>();
  for (const entry of found) byPath.set(entry.path, entry);
  return [...byPath.values()].sort((left, right) => compareCodePoints(left.path, right.path));
}

/**
 * How many directories below `.riptide/` a sim crate, a risk surface or an
 * Assessment is looked for. One limit for all three: a crate found where its
 * surface is not would ask for a sweep that already ran.
 */
const PIPELINE_OUTPUT_MAX_DEPTH = 12;

async function findFiles(root: string, options: FileSearchOptions): Promise<FoundPath[]> {
  const rootStats = await safeStat(root);
  if (!rootStats?.isDirectory()) return [];
  const found: FoundPath[] = [];

  async function walk(dir: string, depthRemaining: number): Promise<void> {
    if (depthRemaining < 0) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => compareCodePoints(left.name, right.name));
    for (const entry of entries) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (options.skipDirs?.has(entry.name)) continue;
        await walk(child, depthRemaining - 1);
      } else if (entry.isFile() && options.include(child, entry.name)) {
        found.push({ path: child, direntName: entry.name });
      }
    }
  }

  await walk(root, options.maxDepth);
  return found.sort((left, right) => compareCodePoints(left.path, right.path));
}

async function safeStat(filePath: string): Promise<import("node:fs").Stats | null> {
  try {
    return await stat(filePath);
  } catch {
    return null;
  }
}

function artifact(kind: ArtifactKind, filePath: string, rootPath: string): ReadinessArtifact {
  return {
    kind,
    path: filePath,
    relativePath: relativeToRoot(rootPath, filePath),
  };
}

function relativeToRoot(rootPath: string, filePath: string): string {
  const relative = path.relative(rootPath, filePath);
  if (relative === "") return ".";
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return relative;
  return filePath;
}

function resolveDeclaredPath(rootPath: string, declaringFilePath: string, declared: string): string {
  if (path.isAbsolute(declared)) return declared;
  const adapterRelative = path.resolve(path.dirname(declaringFilePath), declared);
  if (existsSync(adapterRelative)) return adapterRelative;
  return path.resolve(rootPath, declared);
}

function shouldResolveDeclaredPath(
  declared: string,
  options: InspectReadinessWorkspaceOptions
): boolean {
  if (options.includeTargetArtifacts !== false) return true;
  return !declared
    .split(/[\\/]+/)
    .filter((segment) => segment.length > 0)
    .some((segment) => DEFAULT_SKIP_DIRS.has(segment));
}

function inspectableDeclaredPath(
  rootPath: string,
  resolvedPath: string | undefined,
  options: InspectReadinessWorkspaceOptions
): string | undefined {
  if (!resolvedPath) return undefined;
  if (options.includeTargetArtifacts !== false) return resolvedPath;
  return isUnderSkippedRepoDir(rootPath, resolvedPath) ? undefined : resolvedPath;
}

function isUnderSkippedRepoDir(rootPath: string, filePath: string): boolean {
  const relative = path.relative(rootPath, filePath);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return false;
  }
  return relative.split(path.sep).some((segment) => DEFAULT_SKIP_DIRS.has(segment));
}

function readNumberRecord(value: unknown): Record<string, number> {
  const record = asRecord(value);
  if (!record) return {};
  const out: Record<string, number> = {};
  for (const [key, child] of Object.entries(record).sort(compareEntries)) {
    if (typeof child === "number" && Number.isFinite(child)) out[key] = child;
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort(compareCodePoints);
}

function compareEntries(left: [string, unknown], right: [string, unknown]): number {
  return compareCodePoints(left[0], right[0]);
}


function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const DEFAULT_SKIP_DIRS = new Set([
  ".git",
  "case-study-readiness",
  "dist",
  "node_modules",
  "reports",
  "target",
]);

async function inspectSimCrates(
  rootPath: string,
  manifests: ReadinessArtifact[]
): Promise<ReadinessSimCrateInspection[]> {
  return Promise.all(
    manifests.map(async (manifest) => {
      const dir = path.dirname(manifest.path);
      const generatedAtMs = (await safeStat(path.join(dir, "src", "types.rs")))?.mtimeMs;
      const declaredAdapter = await readSetupGapsAdapter(path.join(dir, "setup-gaps.json"));
      // Relative to the sim crate; crates generated before that wrote an absolute path.
      const adapterPath = declaredAdapter ? path.resolve(dir, declaredAdapter) : undefined;
      const sources = [
        ...[manifest.path, path.join(dir, "Cargo.toml")].map((file) => ({ path: file })),
        ...(await findFiles(path.join(dir, "src"), {
          maxDepth: 6,
          skipDirs: DEFAULT_SKIP_DIRS,
          include: (_filePath, name) => name.endsWith(".rs"),
        })),
      ];
      const newestSource = newest(await timedFiles(rootPath, sources.map((entry) => entry.path)));
      return {
        ...manifest,
        ...(generatedAtMs !== undefined ? { generatedAtMs } : {}),
        ...(adapterPath ? { adapterRelativePath: relativeToRoot(rootPath, adapterPath) } : {}),
        generatorInputs: adapterPath ? await timedFiles(rootPath, await generatorInputPaths(rootPath, adapterPath)) : [],
        ...(newestSource ? { newestSource } : {}),
        inputsSha256: await crateInputsSha256(dir),
      };
    })
  );
}

async function readSetupGapsAdapter(setupGapsPath: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(setupGapsPath, "utf8")) as { adapter?: unknown };
    return typeof parsed.adapter === "string" ? parsed.adapter : undefined;
  } catch {
    return undefined;
  }
}

/** The adapter plus the program `.so` and IDL it declares. */
async function generatorInputPaths(rootPath: string, adapterPath: string): Promise<string[]> {
  const paths = [adapterPath];
  try {
    const root = asRecord(parseToml(await readFile(adapterPath, "utf8"), adapterPath)) ?? {};
    for (const key of ["program_so", "idl_path"]) {
      const declared = readString(root[key]);
      if (declared && shouldResolveDeclaredPath(declared, {})) {
        paths.push(resolveDeclaredPath(rootPath, adapterPath, declared));
      }
    }
  } catch {
    // An adapter that no longer parses still counts by its own time.
  }
  return paths;
}

async function timedFiles(rootPath: string, filePaths: string[]): Promise<ReadinessTimedFile[]> {
  const timed: ReadinessTimedFile[] = [];
  for (const filePath of filePaths) {
    const stats = await safeStat(filePath);
    if (stats?.isFile()) timed.push({ relativePath: relativeToRoot(rootPath, filePath), mtimeMs: stats.mtimeMs });
  }
  return timed;
}

function newest(files: ReadinessTimedFile[]): ReadinessTimedFile | undefined {
  return files.reduce<ReadinessTimedFile | undefined>(
    (best, file) => (best === undefined || file.mtimeMs > best.mtimeMs ? file : best),
    undefined
  );
}

async function inspectRiskSurfaces(rootPath: string, riptidePath: string): Promise<ReadinessRiskSurfaceInspection[]> {
  const surfaces: ReadinessRiskSurfaceInspection[] = [];
  for (const found of await inspectNamedArtifacts(rootPath, riptidePath, "risk-surface.json", "risk-surface")) {
    try {
      const [bytes, stats] = await Promise.all([readFile(found.path), stat(found.path)]);
      const summary = await readFile(path.join(path.dirname(found.path), "campaign-summary.json")).catch(() => null);
      const parsed = summary ? summaryFields(summary.toString("utf8")) : {};
      const crateDir = parsed.crate !== undefined ? path.resolve(path.dirname(found.path), parsed.crate) : undefined;
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const provenance =
        parsed.provenance && crateDir
          ? await checkSurfaceProvenance(rootPath, crateDir, sha256, parsed.surfaceSha256, parsed.provenance)
          : undefined;
      surfaces.push({
        ...found,
        mtimeMs: stats.mtimeMs,
        sha256,
        ...(summary ? { summarySha256: createHash("sha256").update(summary).digest("hex") } : {}),
        ...(crateDir !== undefined ? { simCrateDir: relativeToRoot(rootPath, crateDir) } : {}),
        ...(parsed.flowsPerIteration !== undefined ? { flowsPerIteration: parsed.flowsPerIteration } : {}),
        ...(provenance ? { provenance } : {}),
      });
    } catch {
      // Vanished between the walk and the read: not a surface.
    }
  }
  return surfaces;
}

interface SummaryFields {
  crate?: string;
  flowsPerIteration?: number;
  surfaceSha256?: string;
  provenance?: { inputs_sha256: string; programs: Array<{ path: string; sha256: string }> | null };
}

function summaryFields(text: string): SummaryFields {
  let parsed: Record<string, unknown>;
  try {
    parsed = asRecord(JSON.parse(text)) ?? {};
  } catch {
    return {};
  }
  const fields: SummaryFields = {};
  if (typeof parsed.guided_sim_crate === "string") fields.crate = parsed.guided_sim_crate;
  const flows = parsed.guided_sim_flows_per_iteration;
  if (typeof flows === "number" && Number.isInteger(flows) && flows > 0) fields.flowsPerIteration = flows;
  const honesty = asRecord(parsed.execution_honesty);
  if (typeof honesty?.surface_sha256 === "string") fields.surfaceSha256 = honesty.surface_sha256;
  const provenance = asRecord(parsed.guided_sim_provenance);
  // Only the current schema: an earlier one wrote `[]` for a runtime that recorded no programs.
  if (provenance && provenance.schema_version === RUN_PROVENANCE_SCHEMA && typeof provenance.inputs_sha256 === "string") {
    fields.provenance = {
      inputs_sha256: provenance.inputs_sha256,
      programs: Array.isArray(provenance.programs)
        ? provenance.programs
            .map((program) => asRecord(program) ?? {})
            .filter((program) => typeof program.path === "string" && typeof program.sha256 === "string")
            .map((program) => ({ path: program.path as string, sha256: program.sha256 as string }))
        : null,
    };
  }
  return fields;
}

/** Whether the files a verified surface came from still agree with what its summary recorded. */
async function checkSurfaceProvenance(
  rootPath: string,
  crateDir: string,
  surfaceSha256: string,
  recordedSurfaceSha256: string | undefined,
  provenance: NonNullable<SummaryFields["provenance"]>
): Promise<NonNullable<ReadinessRiskSurfaceInspection["provenance"]>> {
  let changedProgram: string | undefined;
  for (const program of provenance.programs ?? []) {
    const file = path.resolve(crateDir, program.path);
    const bytes = await readFile(file).catch(() => null);
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== program.sha256) {
      changedProgram = relativeToRoot(rootPath, file);
      break;
    }
  }
  return {
    inputsSha256: provenance.inputs_sha256,
    surfaceMatchesSummary: recordedSurfaceSha256 === surfaceSha256,
    ...(changedProgram ? { changedProgram } : {}),
    noPrograms: provenance.programs === null,
  };
}

async function inspectAssessments(rootPath: string, riptidePath: string): Promise<ReadinessAssessmentInspection[]> {
  const assessments: ReadinessAssessmentInspection[] = [];
  for (const found of await inspectNamedArtifacts(rootPath, riptidePath, "assessment.json", "assessment")) {
    let surfaceSha256: string | undefined;
    let summarySha256: string | undefined;
    try {
      const parsed = JSON.parse(await readFile(found.path, "utf8")) as {
        reproduction?: { hashes?: { surface_sha256?: unknown; summary_sha256?: unknown } };
      };
      const hashes = parsed.reproduction?.hashes;
      if (typeof hashes?.surface_sha256 === "string") surfaceSha256 = hashes.surface_sha256;
      if (typeof hashes?.summary_sha256 === "string") summarySha256 = hashes.summary_sha256;
    } catch {
      // Unreadable: kept, with no surface it can be matched to.
    }
    assessments.push({ ...found, ...(surfaceSha256 ? { surfaceSha256 } : {}), ...(summarySha256 ? { summarySha256 } : {}) });
  }
  return assessments;
}

/** Every file called `basename` under `.riptide/`, wherever the agent pointed `--out`. */
async function inspectNamedArtifacts(
  rootPath: string,
  riptidePath: string,
  basename: string,
  kind: ArtifactKind
): Promise<ReadinessArtifact[]> {
  const files = await findFiles(riptidePath, {
    maxDepth: PIPELINE_OUTPUT_MAX_DEPTH,
    skipDirs: DEFAULT_SKIP_DIRS,
    include: (_filePath, name) => name === basename,
  });
  return files.map((entry) => artifact(kind, entry.path, rootPath));
}
