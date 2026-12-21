// Readiness gap analysis: where a repo stands on the sim pipeline an agent
// runs (adapter → `sim generate` → `sim run` + `sim surface` → `assess`) and
// the exact command for the stage that is missing.
//
// A stage counts as done when the file it writes exists under `.riptide/`;
// readiness never runs a stage, so it cannot say whether an output is current.

import path from "node:path";

import {
  compareSupportLevels,
  createReadinessReport,
  evaluateSupportLevel,
  type ReadinessBoundary,
  type ReadinessEvidence,
  type ReadinessNextAction,
  type ReadinessReason,
  type ReadinessReport,
  type ReadinessSemanticHygieneFinding,
  type SupportEvidenceSnapshot,
  type SupportLevelId,
} from "./model.js";
import {
  inspectReadinessWorkspace,
  type ReadinessAdapterInspection,
  type ReadinessInspection,
  type ReadinessSimCrateInspection,
  type ReadinessTimedFile,
} from "./inspector.js";
import { FAMILIES, FAMILY_CLASS, FLOOR_INVARIANTS } from "../sim/floor-invariants.js";

export interface AnalyzeReadinessGapsOptions {
  candidate?: string;
  targetLevel?: SupportLevelId | null;
  includeTargetArtifacts?: boolean;
  validateAdapters?: boolean;
}

export interface InspectAndAnalyzeReadinessResult {
  inspection: ReadinessInspection;
  report: ReadinessReport;
}

interface ReadinessFacts {
  evidenceSnapshot: SupportEvidenceSnapshot;
  buildArtifactPaths: string[];
  /** The command that compiles this repo's program. */
  buildCommand: string;
  validAdapters: ReadinessAdapterInspection[];
  invalidAdapters: ReadinessAdapterInspection[];
  simCratePaths: string[];
  /** Current sim crates no current risk surface was built from (their Riptide.toml paths). */
  unrunCratePaths: string[];
  riskSurfacePaths: string[];
  assessmentPaths: string[];
  /** Outputs that exist but were made from inputs that have changed since. */
  stale: {
    simCrate?: { output: string; changed: string; adapter?: string };
    riskSurface?: { output: string; changed: string };
    assessment?: { output: string };
  };
}

type CoreSemanticClass =
  | "lending.v1"
  | "amm.v1"
  | "perps-margin.v1"
  | "lst.v1"
  | "stablecoin.v1";

export async function inspectAndAnalyzeReadiness(
  inputPath: string,
  options: AnalyzeReadinessGapsOptions = {}
): Promise<InspectAndAnalyzeReadinessResult> {
  const inspection = await inspectReadinessWorkspace(inputPath, {
    includeTargetArtifacts: options.includeTargetArtifacts,
    validateAdapters: options.validateAdapters,
  });
  return {
    inspection,
    report: analyzeReadinessInspection(inspection, options),
  };
}

export function analyzeReadinessInspection(
  inspection: ReadinessInspection,
  options: AnalyzeReadinessGapsOptions = {}
): ReadinessReport {
  const facts = collectFacts(inspection);
  const evaluation = evaluateSupportLevel(facts.evidenceSnapshot);
  const nextLevel =
    options.targetLevel && compareSupportLevels(evaluation.current, options.targetLevel) >= 0
      ? null
      : evaluation.next;
  const reasons = buildReasons(inspection, facts, nextLevel);

  return createReadinessReport({
    repo: {
      candidate: options.candidate ?? path.basename(inspection.rootPath),
      path: inspection.rootPath,
      ...(inspection.repo.remoteUrl ? { remoteUrl: inspection.repo.remoteUrl } : {}),
      ...(inspection.repo.branch ? { branch: inspection.repo.branch } : {}),
      ...(inspection.repo.commit ? { commit: inspection.repo.commit } : {}),
      ...(inspection.repo.dirty !== undefined ? { dirty: inspection.repo.dirty } : {}),
    },
    evidenceSnapshot: facts.evidenceSnapshot,
    targetLevel: options.targetLevel ?? null,
    evidence: buildEvidence(inspection, facts),
    partialReasons: reasons.partial,
    blockedReasons: reasons.blocked,
    blockers: reasons.blocked,
    nextActions: buildNextActions(facts, [...reasons.blocked, ...reasons.partial]),
    warnings: buildWarnings(inspection, facts),
    boundaries: buildBoundaries(facts),
    semanticHygieneFindings: buildSemanticHygieneFindings(inspection, facts),
  });
}

function collectFacts(inspection: ReadinessInspection): ReadinessFacts {
  const buildArtifactPaths = uniqueSorted([
    ...(inspection.build.anchorToml ? [inspection.build.anchorToml.relativePath] : []),
    ...(inspection.build.cargoToml ? [inspection.build.cargoToml.relativePath] : []),
    ...inspection.build.programSources.map((entry) => entry.relativePath),
    ...inspection.build.idls.map((entry) => entry.relativePath),
    ...inspection.build.programBinaries.map((entry) => entry.relativePath),
  ]);
  const validAdapters = inspection.riptide.adapters.filter(
    (adapter) => adapter.validationStatus === "valid"
  );
  const invalidAdapters = inspection.riptide.adapters.filter(
    (adapter) => adapter.validationStatus !== "valid"
  );
  // A stage counts only when its output was made from the current inputs.
  const stale: ReadinessFacts["stale"] = {};
  const crates = inspection.riptide.simCrates;
  const currentCrates = crates.filter((crate) => simCrateChangedInput(crate) === undefined);
  const staleCrate = crates.find((crate) => simCrateChangedInput(crate) !== undefined);
  if (currentCrates.length === 0 && staleCrate) {
    stale.simCrate = {
      output: staleCrate.relativePath,
      changed: simCrateChangedInput(staleCrate)!.relativePath,
      ...(staleCrate.adapterRelativePath ? { adapter: staleCrate.adapterRelativePath } : {}),
    };
  }
  const newestSource = currentCrates
    .map((crate) => crate.newestSource)
    .filter((file): file is ReadinessTimedFile => file !== undefined)
    .sort((left, right) => right.mtimeMs - left.mtimeMs)[0];
  const surfaces = currentCrates.length > 0 ? inspection.riptide.riskSurfaces : [];
  const crateDir = (crate: { relativePath: string }) => path.posix.dirname(crate.relativePath);
  // A surface whose summary names its crate is current when that crate is and
  // the surface is newer than its sources; one from before summaries named the
  // crate is judged against every crate's sources.
  const currentSurfaces = surfaces.filter((surface) => {
    if (surface.simCrateDir === undefined) return !newestSource || surface.mtimeMs >= newestSource.mtimeMs;
    const crate = currentCrates.find((entry) => crateDir(entry) === surface.simCrateDir);
    return crate !== undefined && (!crate.newestSource || surface.mtimeMs >= crate.newestSource.mtimeMs);
  });
  const unrunCrates = currentCrates.filter(
    (crate) =>
      !currentSurfaces.some((surface) => surface.simCrateDir === undefined || surface.simCrateDir === crateDir(crate))
  );
  if (currentSurfaces.length === 0 && surfaces.length > 0 && newestSource) {
    stale.riskSurface = { output: surfaces[0]!.relativePath, changed: newestSource.relativePath };
  }
  const assessments = currentSurfaces.length > 0 ? inspection.riptide.assessments : [];
  // An Assessment is current when it was built from a current surface and,
  // when it recorded one, the summary beside it: the summary carries what the
  // sweep sent and what the program refused, which the surface does not.
  const currentAssessments = assessments.filter((assessment) =>
    currentSurfaces.some(
      (surface) =>
        assessment.surfaceSha256 === surface.sha256 &&
        (assessment.summarySha256 === undefined || assessment.summarySha256 === surface.summarySha256)
    )
  );
  if (currentAssessments.length === 0 && assessments.length > 0) {
    stale.assessment = { output: assessments[0]!.relativePath };
  }

  const simCratePaths = uniqueSorted(currentCrates.map((entry) => entry.relativePath));
  const unrunCratePaths = currentSurfaces.length > 0 ? uniqueSorted(unrunCrates.map((entry) => entry.relativePath)) : [];
  const riskSurfacePaths = uniqueSorted(currentSurfaces.map((entry) => entry.relativePath));
  const assessmentPaths = uniqueSorted(currentAssessments.map((entry) => entry.relativePath));

  return {
    evidenceSnapshot: {
      candidate_record: true,
      local_repo: inspection.repo.exists && inspection.repo.isDirectory,
      build_or_program_artifacts: buildArtifactPaths.length > 0,
      riptide_workspace: inspection.riptide.present && validAdapters.length > 0,
      sim_crate: simCratePaths.length > 0,
      risk_surface: riskSurfacePaths.length > 0 && unrunCratePaths.length === 0,
      assessment: assessmentPaths.length > 0,
    },
    buildArtifactPaths,
    buildCommand: inspection.build.anchorToml ? "anchor build" : "cargo build-sbf",
    validAdapters,
    invalidAdapters,
    simCratePaths,
    unrunCratePaths,
    riskSurfacePaths,
    assessmentPaths,
    stale,
  };
}

/** The newest generator input (adapter, program, IDL) written after the crate was generated. */
function simCrateChangedInput(crate: ReadinessSimCrateInspection): ReadinessTimedFile | undefined {
  if (crate.generatedAtMs === undefined) return undefined;
  return crate.generatorInputs
    .filter((input) => input.mtimeMs > crate.generatedAtMs!)
    .sort((left, right) => right.mtimeMs - left.mtimeMs)[0];
}

function buildEvidence(inspection: ReadinessInspection, facts: ReadinessFacts): ReadinessEvidence[] {
  const snapshot = facts.evidenceSnapshot;
  return [
    {
      key: "candidate_record",
      present: true,
      label: "candidate",
      paths: [inspection.rootPath],
      notes: ["readiness inspection was requested for this local path"],
    },
    {
      key: "local_repo",
      present: snapshot.local_repo === true,
      label: "local repository",
      paths: snapshot.local_repo ? [inspection.rootPath] : [],
      notes: repoNotes(inspection),
    },
    {
      key: "build_or_program_artifacts",
      present: snapshot.build_or_program_artifacts === true,
      label: "build, IDL, or program artifacts",
      paths: facts.buildArtifactPaths,
      notes: inspection.repo.stackMarkers,
    },
    {
      key: "riptide_workspace",
      present: snapshot.riptide_workspace === true,
      label: ".riptide workspace with a valid adapter",
      paths: facts.validAdapters.map((adapter) => adapter.relativePath),
      notes: inspection.riptide.adapters.map(adapterSummaryNote),
    },
    {
      key: "sim_crate",
      present: snapshot.sim_crate === true,
      label: "generated sim crate (Riptide.toml)",
      paths: facts.simCratePaths,
      notes: [],
    },
    {
      key: "risk_surface",
      present: snapshot.risk_surface === true,
      label: "risk surface (risk-surface.json)",
      paths: facts.riskSurfacePaths,
      notes: [],
    },
    {
      key: "assessment",
      present: snapshot.assessment === true,
      label: "assessment (assessment.json)",
      paths: facts.assessmentPaths,
      notes: [],
    },
  ];
}

function buildReasons(
  inspection: ReadinessInspection,
  facts: ReadinessFacts,
  nextLevel: SupportLevelId | null
): { partial: ReadinessReason[]; blocked: ReadinessReason[] } {
  const blocked: ReadinessReason[] = [];
  const partial: ReadinessReason[] = [];

  if (!inspection.repo.exists || !inspection.repo.isDirectory) {
    blocked.push({
      code: "local-repo-not-found",
      layer: "repo",
      message: "No local repository directory was discovered at the requested path.",
      evidence: [inspection.inputPath],
    });
  } else if (facts.buildArtifactPaths.length === 0) {
    blocked.push({
      code: "missing-build-or-program-artifacts",
      layer: "build",
      message:
        "No Anchor, Rust program source, IDL, or SBF artifact was discovered, so an adapter has no program surface to bind to.",
    });
  } else if (inspection.build.programBinaries.length === 0 && facts.validAdapters.length === 0) {
    blocked.push({
      code: "program-not-built",
      layer: "build",
      message:
        "The program has source but no compiled binary (target/deploy/*.so) or IDL yet, so there is nothing to simulate and no IDL to map from.",
      evidence: facts.buildArtifactPaths,
    });
  }

  if (facts.evidenceSnapshot.build_or_program_artifacts && !inspection.riptide.present) {
    partial.push({
      code: "missing-riptide-workspace",
      layer: "adapter",
      message: "Program artifacts exist, but no .riptide workspace was discovered.",
    });
  } else if (inspection.riptide.present && inspection.riptide.adapters.length === 0) {
    partial.push({
      code: "missing-adapter",
      layer: "adapter",
      message: "The .riptide workspace has no adapter TOML.",
      evidence: inspection.riptide.path ? [relativeToRoot(inspection, inspection.riptide.path)] : [],
    });
  }

  for (const adapter of facts.invalidAdapters) {
    blocked.push({
      code: "adapter-unreadable-or-invalid",
      layer: "adapter",
      message: `Adapter ${adapter.relativePath} does not load: ${adapter.validationError ?? "unknown validation error"}.`,
      evidence: [adapter.relativePath],
    });
  }

  if (nextLevel === "L4" && facts.stale.simCrate) {
    const { output, changed } = facts.stale.simCrate;
    partial.push({
      code: "sim-crate-stale",
      layer: "sim",
      message: `${changed} changed after the sim crate was generated (${output}), so the crate no longer matches it.`,
      evidence: [output, changed],
    });
  } else if (nextLevel === "L4" && facts.validAdapters.length > 0) {
    partial.push({
      code: "sim-crate-missing",
      layer: "sim",
      message: "The adapter loads, but no sim crate has been generated from it yet.",
      evidence: facts.validAdapters.map((adapter) => adapter.relativePath),
    });
  }
  if (nextLevel === "L5" && facts.stale.riskSurface) {
    const { output, changed } = facts.stale.riskSurface;
    partial.push({
      code: "risk-surface-stale",
      layer: "surface",
      message: `${changed} changed after ${output} was built, so the surface does not reflect the current sim.`,
      evidence: [output, changed],
    });
  } else if (nextLevel === "L5" && facts.unrunCratePaths.length > 0) {
    partial.push({
      code: "risk-surface-missing",
      layer: "surface",
      message: `No current risk surface was built from ${facts.unrunCratePaths.join(", ")}: every sim crate needs a sweep of its own.`,
      evidence: facts.unrunCratePaths,
    });
  } else if (nextLevel === "L5") {
    partial.push({
      code: "risk-surface-missing",
      layer: "surface",
      message: "The sim crate exists, but no sweep has been turned into a risk surface yet.",
      evidence: facts.simCratePaths,
    });
  }
  if (nextLevel === "L6" && facts.stale.assessment) {
    partial.push({
      code: "assessment-stale",
      layer: "assessment",
      message: `${facts.stale.assessment.output} was built from a risk surface no longer on disk (its surface_sha256 and summary_sha256 match no current risk-surface.json and the campaign-summary.json beside it).`,
      evidence: [facts.stale.assessment.output, ...facts.riskSurfacePaths],
    });
  } else if (nextLevel === "L6") {
    partial.push({
      code: "assessment-missing",
      layer: "assessment",
      message: "A risk surface exists, but no assessment has been written from it yet.",
      evidence: facts.riskSurfacePaths,
    });
  }

  for (const adapter of facts.validAdapters) {
    const inferred = inferCoreSemanticClassCandidate(adapter);
    if (!adapter.semanticClassSupported && inferred) {
      partial.push({
        code: "core-semantic-class-available",
        layer: "semantics",
        message: `Adapter ${adapter.relativePath} looks like a ${inferred} protocol but declares no [semantics] class; declaring it wires the family's Floor Invariants into the generated sim.`,
        evidence: [adapter.relativePath],
      });
    }
    if (adapter.semanticClassSupported && adapter.expressionInvariants.length === 0) {
      partial.push({
        code: "semantic-mapping-without-expression-invariants",
        layer: "invariants",
        message: `Adapter ${adapter.relativePath} declares ${adapter.semanticClass} but no [[semantics.invariants]], so the sim checks only the family's Floor Invariants (${floorInvariantIds(adapter.semanticClass)}), not the protocol's own rules.`,
        evidence: [adapter.relativePath],
      });
    }
  }

  return { partial, blocked };
}

/** One action per reason, in the order the reasons were found: the first is the step to take now. */
function buildNextActions(facts: ReadinessFacts, reasons: ReadinessReason[]): ReadinessNextAction[] {
  const actions: ReadinessNextAction[] = [];
  const add = (layer: ReadinessNextAction["layer"], action: string) => {
    if (!actions.some((entry) => entry.action === action)) actions.push({ layer, action });
  };
  const adapter =
    facts.stale.simCrate?.adapter ?? facts.validAdapters[0]?.relativePath ?? ".riptide/adapters/<protocol>.toml";
  const simManifest = facts.unrunCratePaths[0] ?? facts.simCratePaths[0] ?? facts.stale.simCrate?.output;
  const simDir = simManifest ? path.posix.dirname(simManifest) : ".riptide/sim";
  const runDir = `${simDir}/artifacts/sweep`;
  const surfaceDir = facts.riskSurfacePaths[0] ? path.posix.dirname(facts.riskSurfacePaths[0]) : runDir;

  for (const reason of reasons) {
    switch (reason.code) {
      case "local-repo-not-found":
        add("repo", "Clone the protocol repo locally, then rerun `riptide readiness <path> --json` against it.");
        break;
      case "program-not-built":
        add(
          "build",
          `Build the program: \`${facts.buildCommand}\`, so target/deploy/*.so and target/idl/*.json exist. Then run \`riptide init --json\` (with \`--force\` if init ran before the build) so the adapter maps instructions from the IDL.`
        );
        break;
      case "missing-build-or-program-artifacts":
        add("build", "Build the program (`anchor build` or `cargo build-sbf`) so target/idl and target/deploy exist, then rerun readiness.");
        break;
      case "missing-riptide-workspace":
      case "missing-adapter":
        add("adapter", "Run `riptide init --json` to scaffold .riptide/adapters/<protocol>.toml from the IDL, then complete its mappings.");
        break;
      case "adapter-unreadable-or-invalid":
        add("adapter", `Fix the adapter error quoted in the blocker (${reason.evidence?.[0] ?? "the adapter"}), then rerun readiness.`);
        break;
      case "sim-crate-missing":
      case "sim-crate-stale":
        add("sim", `Run \`riptide sim generate --adapter ${adapter} --json\` and resolve any setup gaps it reports.`);
        break;
      case "risk-surface-missing":
      case "risk-surface-stale":
        add(
          "surface",
          `Run \`riptide sim run ${simDir} --out ${runDir} --json\`, then \`riptide sim surface ${runDir} --sim ${simDir} --json\`.`
        );
        break;
      case "assessment-missing":
      case "assessment-stale":
        add("assessment", `Run \`riptide assess ${surfaceDir} --json --out .riptide/assessments/001\`.`);
        break;
      case "core-semantic-class-available":
        add("semantics", semanticMappingAction(facts.validAdapters));
        break;
      case "semantic-mapping-without-expression-invariants":
        add(
          "invariants",
          "Add the protocol's own rules as [[semantics.invariants]] expressions over the adapter's roles (see the family library), then regenerate the sim crate."
        );
        break;
    }
  }
  return actions;
}

function buildWarnings(inspection: ReadinessInspection, facts: ReadinessFacts): string[] {
  const warnings: string[] = [];
  if (inspection.repo.dirty) {
    warnings.push("repo has uncommitted or untracked local changes; readiness evidence may include local-only work");
  }
  for (const adapter of facts.validAdapters) {
    if (adapter.protocol === "generic" && !adapter.semanticClassSupported) {
      warnings.push(`${adapter.relativePath}: generic runtime adapter has no supported semantic class yet`);
    }
    if (adapter.semanticClass && !adapter.semanticClassSupported) {
      warnings.push(`${adapter.relativePath}: semantic class ${adapter.semanticClass} is not a supported core class`);
    }
    if (adapter.errorRegistry.count === 0) {
      warnings.push(`${adapter.relativePath}: no program error registry entries discovered`);
    }
  }
  return warnings;
}

function buildBoundaries(facts: ReadinessFacts): ReadinessBoundary[] {
  const boundaries: ReadinessBoundary[] = [];
  if (facts.evidenceSnapshot.sim_crate) {
    boundaries.push({
      scope: "pipeline",
      description:
        "A stage counts only when its output is current: the sim crate and risk surface by file modification time against their inputs, the assessment by the risk-surface hash it records. A copy or checkout that resets file times can mark a current output stale; rerunning that stage clears it.",
    });
  }
  if (facts.validAdapters.length > 0 && !facts.validAdapters.some((adapter) => adapter.semanticClassSupported)) {
    boundaries.push({
      scope: "semantic",
      description: "No adapter declares a supported [semantics] class, so no family Floor Invariants are checked.",
    });
  }
  return boundaries;
}

function buildSemanticHygieneFindings(
  inspection: ReadinessInspection,
  facts: ReadinessFacts
): ReadinessSemanticHygieneFinding[] {
  const findings: ReadinessSemanticHygieneFinding[] = [];
  for (const adapter of facts.validAdapters) {
    const inferred = inferCoreSemanticClassCandidate(adapter);
    if (!adapter.semanticClassSupported && inferred) {
      findings.push({
        concept: inferred,
        classification: "adapter",
        severity: "info",
        recommendedLocation: "adapter",
        message: `Core semantic class ${inferred} already exists; ${adapter.relativePath} should map onto it through adapter semantics instead of adding protocol-specific core concepts.`,
      });
    }
    if (adapter.semanticClass && !adapter.semanticClassSupported) {
      findings.push({
        concept: adapter.semanticClass,
        classification: "extension_candidate",
        severity: "warn",
        recommendedLocation: "extension_candidates",
        message:
          "Unsupported semantic class names need reuse evidence before they become reusable core extensions; until then keep the concept in the adapter or a custom observation.",
      });
    }
  }
  if (facts.validAdapters.length === 0 && inspection.riptide.adapters.length > 0) {
    findings.push({
      concept: "adapter-validation",
      classification: "adapter",
      severity: "warn",
      recommendedLocation: "adapter",
      message: "Adapters are present but none loads, so semantic hygiene cannot be evaluated. Fix the adapter first.",
    });
  }
  return findings;
}

function floorInvariantIds(semanticClass: string | undefined): string {
  const family = FAMILIES.find((candidate) => FAMILY_CLASS[candidate] === semanticClass) ?? "generic";
  return FLOOR_INVARIANTS[family].map((floor) => floor.id).join(", ");
}

function repoNotes(inspection: ReadinessInspection): string[] {
  const notes: string[] = [];
  if (inspection.repo.isGitRepo) {
    if (inspection.repo.remoteUrl) notes.push(`remote: ${inspection.repo.remoteUrl}`);
    if (inspection.repo.branch) notes.push(`branch: ${inspection.repo.branch}`);
    if (inspection.repo.commit) notes.push(`commit: ${inspection.repo.commit}`);
    if (inspection.repo.dirty !== undefined) notes.push(`dirty: ${inspection.repo.dirty}`);
  } else {
    notes.push("not a git worktree");
  }
  return notes;
}

function adapterSummaryNote(adapter: ReadinessAdapterInspection): string {
  const parts = [
    adapter.validationStatus,
    adapter.runtime ? `runtime=${adapter.runtime}` : null,
    adapter.semanticClass ? `semantic=${adapter.semanticClass}` : "semantic=none",
    `${adapter.actions.length} action(s)`,
    `${adapter.observations.length} observation(s)`,
    `${adapter.invariants.length} invariant(s)`,
  ].filter((part): part is string => part !== null);
  return `${adapter.relativePath}: ${parts.join(", ")}`;
}

function semanticMappingAction(adapters: ReadinessAdapterInspection[]): string {
  const inferred = uniqueSorted(
    adapters
      .map(inferCoreSemanticClassCandidate)
      .filter((value): value is CoreSemanticClass => value !== null)
  );
  if (inferred.length > 0) {
    return `Add a [semantics] block with class = "${inferred[0]}" and map its roles, then regenerate the sim crate.`;
  }
  return "Add a supported [semantics] mapping to the adapter, then regenerate the sim crate.";
}

function inferCoreSemanticClassCandidate(
  adapter: ReadinessAdapterInspection
): CoreSemanticClass | null {
  if (adapter.semanticClassSupported) return adapter.semanticClass as CoreSemanticClass;
  const tokens = [
    adapter.name,
    ...adapter.actions,
    ...adapter.accounts,
    ...adapter.observations,
    ...adapter.derivedObservations,
  ].map((token) => token.toLowerCase());
  const has = (...needles: string[]) =>
    needles.some((needle) => tokens.some((token) => token.includes(needle)));
  const hasAll = (...needles: string[]) =>
    needles.every((needle) => tokens.some((token) => token.includes(needle)));

  if (has("liquidate") || hasAll("borrow", "collateral")) return "lending.v1";
  if (has("stable", "peg", "psm") || hasAll("mint", "redeem", "collateral")) return "stablecoin.v1";
  if (has("swap") && has("liquidity", "reserve", "lp")) return "amm.v1";
  if (has("perp", "funding") || hasAll("margin", "collateral")) return "perps-margin.v1";
  if (has("lst", "exchange_rate", "withdrawal_queue") || hasAll("stake", "reserve")) return "lst.v1";
  return null;
}

function relativeToRoot(inspection: ReadinessInspection, filePath: string): string {
  const relative = path.relative(inspection.rootPath, filePath);
  if (relative === "") return ".";
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return relative;
  return filePath;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort(compareStrings);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
