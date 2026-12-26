// The Assessment Context: the agent-written sidecar that sits beside the
// Engine's `assessment.json` (ADR 0002), and the structural gate the Skill
// runs before it declares an Assessment complete. The gate checks structure
// only — required fields and sections — never the agent's prose.

import { readFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { checkBreachEvidence, heldNotJudged } from "./breach-evidence.js";
import { assessmentDigestOf, type AssessmentModel } from "./model.js";
import { generateAssessmentNarrative } from "./narrative.js";
import { renderAssessmentMarkdown } from "./render-markdown.js";
import { FAMILIES, FLOOR_INVARIANTS, isFloorInvariant, type Family } from "../sim/floor-invariants.js";
import { canonicalJson, type JsonValue } from "../state-pack/json.js";
import type { CommandError } from "../contract/index.js";
import type { GuidedSimSkip } from "../campaign/aggregation.js";
import { cliPackageVersion } from "../version.js";

export const ASSESSMENT_CONTEXT_SCHEMA_VERSION = "assessment-context.v1" as const;

export const ASSESSMENT_CONTEXT_FILE = "assessment-context.json";
export const ENGINE_OUTPUT_FILE = "assessment.json";
export const COMPOSED_REPORT_FILE = "assessment.md";

export const DEPTHS = ["default", "deep"] as const;

/** The `## ` headings the composed `assessment.md` carries, in this order, Scope Declaration first. */
export const REQUIRED_REPORT_SECTIONS = [
  "Scope Declaration",
  "Coverage",
  "Gaps",
  "Invariants",
  "Engine Output"
] as const;

export const PROVENANCES = ["floor", "agent"] as const;
export const FIRING_CHECK_RESULTS = ["fired", "did-not-fire", "not-run"] as const;
export const INVARIANT_OUTCOMES = ["held", "breached", "gap"] as const;

/** The npm package the Version Pin names; a Breach replays against exactly that Engine version. */
export const ENGINE_PACKAGE = "@riptidesim/cli";

/** An Engine command run by the pinned Engine, fetched from npm rather than whatever is installed. */
export function pinnedEngineCommand(engineVersion: string, args: string): string {
  return `npx --yes ${ENGINE_PACKAGE}@${engineVersion} ${args}`;
}

/**
 * The exact replay command for a Breach: `sim debug` on the Workspace's sim
 * crate, run by the pinned Engine, at the seed and, in a sweep, the coordinate
 * the iteration ran at, one `--at` per axis in the order the Breach names them.
 */
export function breachReplayCommand(
  engineVersion: string,
  seed: string,
  coordinate: Record<string, number> = {},
  flowsPerIteration?: number
): string {
  return pinnedEngineCommand(engineVersion, debugArgs(seed, coordinate, flowsPerIteration));
}

/**
 * `sim debug` replaying one iteration: its seed, its sweep coordinate, and its
 * flow count when above the runner's default of one, so the replay runs every
 * flow the iteration ran.
 */
export function debugArgs(seed: string, coordinate: Record<string, number> = {}, flowsPerIteration?: number): string {
  const at = Object.entries(coordinate)
    .map(([axis, value]) => ` --at ${axis}=${value}`)
    .join("");
  const flows = flowsPerIteration !== undefined && flowsPerIteration > 1 ? ` --flows ${flowsPerIteration}` : "";
  return `sim debug .riptide/sim --seed ${seed}${at}${flows}`;
}

/** A Causal Trace cites ticks as `T<n>` (`**T4**`, `T3–T7`). */
const TICK_CITATION = /\bT\d+\b/;

const text = z.string().trim().min(1);

const exercise = z
  .object({ exercised: z.array(text), not_exercised: z.array(text) })
  .strict()
  .superRefine((value, ctx) => {
    const exercised = new Set(value.exercised);
    for (const name of value.not_exercised) {
      if (exercised.has(name)) {
        ctx.addIssue({
          code: "custom",
          path: ["not_exercised"],
          message: `${JSON.stringify(name)} is listed as both exercised and not exercised`
        });
      }
    }
  });

/**
 * The Version Pin an output records. It goes into the commands an output offers
 * to run, where npm would read anything but a plain version as another package.
 */
export const engineVersion = z.string().regex(/^\d+\.\d+\.\d+$/, "must be an exact Engine version, such as 0.13.0");

export const AssessmentContextSchema = z.object({
  schema_version: z.literal(ASSESSMENT_CONTEXT_SCHEMA_VERSION),
  skill_version: text,
  engine_version: engineVersion,
  depth: z.enum(DEPTHS),
  scope_declaration: z.array(
    z.object({ assumption: text, reason: text, override: text }).strict()
  ),
  coverage: z.object({ instructions: exercise, actors: exercise }).strict(),
  gaps: z.array(z.object({ subject: text, reason: text, unblock: text }).strict()),
  family: z.enum(FAMILIES),
  invariants: z
    .array(
      z
        .object({
          id: text,
          provenance: z.enum(PROVENANCES),
          firing_check: z.enum(FIRING_CHECK_RESULTS),
          outcome: z.enum(INVARIANT_OUTCOMES)
        })
        .strict()
    )
    .superRefine((invariants, ctx) => {
      const seen = new Set<string>();
      invariants.forEach((invariant, index) => {
        if (seen.has(invariant.id)) {
          ctx.addIssue({
            code: "custom",
            path: [index, "id"],
            message: `invariant ${JSON.stringify(invariant.id)} is listed more than once`
          });
        }
        seen.add(invariant.id);
      });
    }),
  // The replay command and Causal Trace are checked by the gate, so their absence gets its own code.
  breaches: z.array(
    z
      .object({
        invariant_id: text,
        seed: z.string().regex(/^[0-9a-fA-F]+$/, "must be the hex seed the run reported"),
        // The iteration's swept parameters; required when the run swept any axis.
        coordinate: z.record(z.string(), z.number().finite()).optional(),
        replay_command: z.string().optional(),
        causal_trace: z.string().optional()
      })
      .strict()
  ),
  // Absent on the first Assessment of a region; `riptide delta` computes it on a rerun.
  delta: z
    .object({
      previous: text,
      metric_moves: z.array(
        z
          .object({
            metric: text,
            previous: z.union([z.string(), z.number(), z.boolean(), z.null()]),
            current: z.union([z.string(), z.number(), z.boolean(), z.null()])
          })
          .strict()
      ),
      gaps_opened: z.array(text),
      gaps_closed: z.array(text),
      new_instructions: z.array(z.object({ instruction: text, exercised: z.boolean() }).strict())
    })
    .strict()
    .optional()
});

export type AssessmentContext = z.infer<typeof AssessmentContextSchema>;

export interface ValidatedAssessment {
  assessment_dir: string;
  context_schema_version: typeof ASSESSMENT_CONTEXT_SCHEMA_VERSION;
  assessment_digest: string;
  depth: AssessmentContext["depth"];
  coverage: {
    instructions: { exercised: number; not_exercised: number };
    actors: { exercised: number; not_exercised: number };
  };
  gaps: number;
  family: Family;
  invariants: Record<(typeof PROVENANCES)[number] | (typeof INVARIANT_OUTCOMES)[number], number> & {
    /** Reported as held, but the Engine Output cannot confirm it at every tested value. */
    not_judged: string[];
  };
  breaches: number;
  /** The Assessment the Delta compares against, or null on the first Assessment of a region. */
  delta_previous: string | null;
}

export type AssessmentValidation =
  | { ok: true; result: ValidatedAssessment }
  | { ok: false; problems: CommandError[] };

/**
 * Check one Assessment directory: the Engine Output `assessment.json` is intact,
 * the Assessment Context sidecar is schema-valid, and the composed
 * `assessment.md` carries every required section and cites the Engine Output.
 * Collects every problem rather than stopping at the first.
 */
export async function validateAssessment(dir: string, label = dir): Promise<AssessmentValidation> {
  const problems: CommandError[] = [];
  const at = { dir, label, rerun: `then rerun \`riptide validate ${label} --json\`` };

  const model = await checkEngineOutput(at, problems);
  const digest = model?.assessment_digest ?? null;
  const context = await checkContext(at, problems, model?.reproduction.flows_per_iteration);
  if (context !== null) {
    checkEngineVersion(context.engine_version, ASSESSMENT_CONTEXT_FILE, at, problems);
    if (model !== null) {
      checkRerunCommands(model, context.engine_version, at, problems);
      checkBreachCoordinates(model, context, at.rerun, problems);
      checkBreachEvidence(model, context, at.rerun, problems);
      checkCoverageEvidence(model, context, at.rerun, problems);
    }
  }
  await checkReport(at, model, context, problems);

  if (problems.length > 0 || model === null || digest === null || context === null) return { ok: false, problems };
  return {
    ok: true,
    result: {
      assessment_dir: label,
      context_schema_version: context.schema_version,
      assessment_digest: digest,
      depth: context.depth,
      coverage: {
        instructions: counts(context.coverage.instructions),
        actors: counts(context.coverage.actors)
      },
      gaps: context.gaps.length,
      family: context.family,
      invariants: {
        floor: context.invariants.filter((inv) => inv.provenance === "floor").length,
        agent: context.invariants.filter((inv) => inv.provenance === "agent").length,
        held: context.invariants.filter((inv) => inv.outcome === "held").length,
        breached: context.invariants.filter((inv) => inv.outcome === "breached").length,
        gap: context.invariants.filter((inv) => inv.outcome === "gap").length,
        not_judged: heldNotJudged(model, context)
      },
      breaches: context.breaches.length,
      delta_previous: context.delta?.previous ?? null
    }
  };
}

/** Where the checks read from, and how their messages name it. */
export interface CheckTarget {
  dir: string;
  label: string;
  rerun: string;
}

/** The Engine-rendered `assessment.json`, once it is shown to match its own digest. */
export async function checkEngineOutput(
  { dir, label, rerun }: CheckTarget,
  problems: CommandError[]
): Promise<AssessmentModel | null> {
  const render = `render the Engine Output with \`riptide assess <guided-sim-root> --out ${label} --json\`, ${rerun}`;
  const raw = await readOptional(path.join(dir, ENGINE_OUTPUT_FILE));
  if (raw === null) {
    problems.push({
      code: "validate_engine_output_missing",
      message: `${ENGINE_OUTPUT_FILE} not found in ${label}`,
      next: render
    });
    return null;
  }
  const parsed = parseJson(raw);
  const digest =
    isRecord(parsed) && typeof parsed.assessment_digest === "string" ? parsed.assessment_digest : null;
  if (!isRecord(parsed) || digest === null) {
    problems.push({
      code: "validate_engine_output_modified",
      message: `${ENGINE_OUTPUT_FILE} is not an Engine-rendered assessment (no assessment_digest)`,
      next: render
    });
    return null;
  }
  const { assessment_digest: _digest, ...facts } = parsed;
  const expected = assessmentDigestOf(facts);
  if (expected !== digest || canonicalJson(parsed as JsonValue) !== raw) {
    problems.push({
      code: "validate_engine_output_modified",
      message: `${ENGINE_OUTPUT_FILE} does not match its assessment_digest; Engine Output was edited after rendering`,
      next: `never edit Engine Output: ${render}`
    });
    return null;
  }
  return parsed as unknown as AssessmentModel;
}

/**
 * The Engine version an output records is the Engine running the gate: the
 * Skill runs every command through its Version Pin, so a mismatch means the
 * output names an Engine that did not produce it.
 */
export function checkEngineVersion(
  recorded: string,
  file: string,
  { label, rerun }: CheckTarget,
  problems: CommandError[]
): void {
  const running = cliPackageVersion();
  if (recorded === running) return;
  problems.push({
    code: "validate_engine_version_mismatch",
    message: `${file} records engine_version ${recorded}, but the Engine running this gate is ${running}`,
    next:
      `record the Version Pin ${running} as engine_version, ${rerun}; an output from Engine ${recorded} ` +
      `is validated by that Engine: \`${pinnedEngineCommand(recorded, `validate ${label} --json`)}\``
  });
}

/** Every rerun command the Engine Output lists runs the pinned Engine, so reproducing it never depends on a local install. */
function checkRerunCommands(
  model: AssessmentModel,
  engineVersion: string,
  { label, rerun }: CheckTarget,
  problems: CommandError[]
): void {
  const prefix = pinnedEngineCommand(engineVersion, "");
  const next =
    `list every rerun command as \`${prefix}<command>\` under reproductionCommands in the assessment input ` +
    `and render the Engine Output again with \`riptide assess --input <assessment-input.json>\`, ${rerun}`;
  const { commands } = model.reproduction;
  if (commands.length === 0) {
    problems.push({
      code: "validate_rerun_unpinned",
      message: `${ENGINE_OUTPUT_FILE} in ${label} lists no rerun command`,
      next
    });
  }
  for (const command of commands) {
    if (!command.startsWith(prefix)) {
      problems.push({
        code: "validate_rerun_unpinned",
        message: `${ENGINE_OUTPUT_FILE} rerun command ${JSON.stringify(command)} does not run the pinned Engine ${engineVersion}`,
        next
      });
    }
  }
}

export async function checkContext(
  { dir, label, rerun }: CheckTarget,
  problems: CommandError[],
  flowsPerIteration?: number
): Promise<AssessmentContext | null> {
  const raw = await readOptional(path.join(dir, ASSESSMENT_CONTEXT_FILE));
  if (raw === null) {
    problems.push({
      code: "validate_context_missing",
      message: `${ASSESSMENT_CONTEXT_FILE} not found in ${label}`,
      next: `write the Assessment Context beside ${ENGINE_OUTPUT_FILE}, ${rerun}`
    });
    return null;
  }
  const context = parseVersioned(
    raw,
    ASSESSMENT_CONTEXT_FILE,
    ASSESSMENT_CONTEXT_SCHEMA_VERSION,
    AssessmentContextSchema,
    "validate_context",
    rerun,
    problems
  );
  if (context === null) return null;

  // An actor is exercised only through an instruction, so no exercised instruction is zero Coverage.
  if (context.coverage.instructions.exercised.length === 0) {
    problems.push({
      code: "validate_coverage_zero",
      message: `${ASSESSMENT_CONTEXT_FILE} exercises no instruction; an Assessment needs Coverage`,
      next:
        "deliver a Blocker Report instead: write blocker-report.json and blocker-report.md " +
        "into their own directory and run `riptide validate` on it"
    });
  }
  const { instructions, actors } = context.coverage;
  checkGapsCover(instructions.not_exercised, actors.not_exercised, context.gaps, rerun, problems);
  checkInvariants(context, rerun, problems);
  checkBreaches(context, rerun, problems, flowsPerIteration);
  return context;
}

/**
 * Every Floor Invariant of the family is reported with `floor` provenance and
 * nothing else is; an invariant counts as held or breached only once its
 * Firing Check fired; an invariant reported as a Gap has one.
 */
function checkInvariants(context: AssessmentContext, rerun: string, problems: CommandError[]): void {
  const { family, invariants, gaps } = context;
  const reported = new Set(invariants.map((inv) => inv.id));
  for (const floor of FLOOR_INVARIANTS[family]) {
    if (!reported.has(floor.id)) {
      problems.push({
        code: "validate_floor_invariant_missing",
        message: `Floor Invariant ${JSON.stringify(floor.id)} of the ${family} family is not reported`,
        next:
          `report ${JSON.stringify(floor.id)} with provenance "floor": wire it through \`riptide sim generate\` ` +
          `(data.floor_invariants), run its Firing Check, and record its outcome, or its Gap, ${rerun}`
      });
    }
  }

  const gapSubjects = new Set(gaps.map((gap) => gap.subject));
  for (const inv of invariants) {
    const floor = isFloorInvariant(family, inv.id);
    if (floor !== (inv.provenance === "floor")) {
      problems.push({
        code: "validate_invariant_provenance_mismatch",
        message: floor
          ? `invariant ${JSON.stringify(inv.id)} is a Floor Invariant of the ${family} family but is labelled agent-authored`
          : `invariant ${JSON.stringify(inv.id)} is not a Floor Invariant of the ${family} family but is labelled floor`,
        next: `set its provenance to ${JSON.stringify(floor ? "floor" : "agent")}, ${rerun}`
      });
    }
    if (inv.outcome !== "gap" && inv.firing_check !== "fired") {
      problems.push({
        code: "validate_invariant_not_fired",
        message: `invariant ${JSON.stringify(inv.id)} is reported as ${inv.outcome} but its Firing Check is ${inv.firing_check}`,
        next:
          `an invariant counts only after its Firing Check fires: set its outcome to "gap" and add a Gap ` +
          `with subject ${JSON.stringify(inv.id)}, or repair it until \`riptide sim run .riptide/sim --firing-check --json\` reports it fired, ${rerun}`
      });
    }
    if (inv.outcome === "gap" && !gapSubjects.has(inv.id)) {
      problems.push({
        code: "validate_gap_missing",
        message: `invariant ${JSON.stringify(inv.id)} is reported as a Gap but has no Gap`,
        next: `add a Gap with subject ${JSON.stringify(inv.id)}, its reason and what would unblock it, ${rerun}`
      });
    }
  }
}

/**
 * The Coverage an Assessment claims is the Coverage the run produced: every
 * instruction listed as exercised was sent by a successful transaction, and
 * every one a successful transaction sent is listed as exercised. The
 * evidence is the instruction names the runtime decoded from what each
 * transaction sent, carried in the Engine Output; a run from before the
 * runtime recorded them is not checked.
 */
function checkCoverageEvidence(
  model: AssessmentModel,
  context: AssessmentContext,
  rerun: string,
  problems: CommandError[]
): void {
  checkCoverageKind(
    "instructions",
    model.scope.instructions_exercised,
    context.coverage.instructions,
    { ran: "a successful transaction of the run sent it", seen: "sent", fix: "make a flow send it successfully" },
    rerun,
    problems,
    model.scope.skips ?? []
  );
  checkCoverageKind(
    "actors",
    model.scope.actors_exercised,
    context.coverage.actors,
    {
      ran: "a successful transaction of the run was sent as it",
      seen: "sent as",
      fix: "send a transaction as it (a persona's actions are sent as its id; tag your own with `.actor(\"<name>\")`)"
    },
    rerun,
    problems
  );
}

function checkCoverageKind(
  kind: "instructions" | "actors",
  evidence: string[] | undefined,
  claimed: { exercised: string[]; not_exercised: string[] },
  words: { ran: string; seen: string; fix: string },
  rerun: string,
  problems: CommandError[],
  skips: GuidedSimSkip[] = []
): void {
  const listed = new Set([...claimed.exercised, ...claimed.not_exercised]);
  if (evidence === undefined) {
    // The run did not record what it sent, so a skipped instruction may also
    // have run; it still has to be accounted for one way or the other.
    for (const skip of skips.filter((entry) => !listed.has(entry.instruction))) {
      problems.push({
        code: "validate_coverage_understated",
        message: `${ASSESSMENT_CONTEXT_FILE} leaves \`${skip.instruction}\` out of coverage.${kind}, but the run skipped ${skip.count} attempt${skip.count === 1 ? "" : "s"} at it because an account it reads was gone`,
        next: `add \`${skip.instruction}\` to coverage.${kind}: to exercised if a transaction of the run sent it, otherwise to not_exercised with a Gap saying why its account was gone, ${rerun}`
      });
    }
    return;
  }
  const ran = new Set(evidence);
  for (const name of claimed.exercised.filter((entry) => !ran.has(entry))) {
    problems.push({
      code: "validate_coverage_unevidenced",
      message: `${ASSESSMENT_CONTEXT_FILE} lists \`${name}\` as exercised, but no ${words.ran.replace(/^a /, "")} (${words.seen}: ${evidence.join(", ") || "none"})`,
      next: `move \`${name}\` to coverage.${kind}.not_exercised with a Gap saying why it never ran, or ${words.fix} and rerun the sweep, ${rerun}`
    });
  }
  for (const name of claimed.not_exercised.filter((entry) => ran.has(entry))) {
    problems.push({
      code: "validate_coverage_understated",
      message: `${ASSESSMENT_CONTEXT_FILE} lists \`${name}\` as not exercised, but ${words.ran}`,
      next: `move \`${name}\` to coverage.${kind}.exercised and drop its Gap, ${rerun}`
    });
  }
  for (const skip of skips.filter((entry) => !ran.has(entry.instruction) && !listed.has(entry.instruction))) {
    problems.push({
      code: "validate_coverage_understated",
      message: `${ASSESSMENT_CONTEXT_FILE} leaves \`${skip.instruction}\` out of coverage.${kind}, but the run skipped ${skip.count} attempt${skip.count === 1 ? "" : "s"} at it because an account it reads was gone, and no transaction of it succeeded, so it was never tested`,
      next: `add \`${skip.instruction}\` to coverage.${kind}.not_exercised with a Gap saying why its account was gone (often init created the wrong address or a flow consumed it first), or fix that and rerun the sweep, ${rerun}`
    });
  }
  for (const name of evidence.filter((entry) => !listed.has(entry))) {
    problems.push({
      code: "validate_coverage_understated",
      message: `${ASSESSMENT_CONTEXT_FILE} leaves \`${name}\` out of coverage.${kind}, but ${words.ran}`,
      next: `add \`${name}\` to coverage.${kind}.exercised, ${rerun}`
    });
  }
}

/**
 * Every breached invariant has a Breach and every Breach names a breached
 * invariant; each Breach carries the exact replay command against the pinned
 * Engine and a Causal Trace that cites ticks and the transactions of
 * exercised instructions.
 */
/**
 * A sweep iteration is a seed at a coordinate, so a Breach in a swept run
 * names its coordinate over exactly the axes the Engine Output's surface swept;
 * a seed alone replays the flows at no sweep value.
 */
function checkBreachCoordinates(
  model: AssessmentModel,
  context: AssessmentContext,
  rerun: string,
  problems: CommandError[]
): void {
  const swept = (model.surface?.axes ?? []).map((axis) => axis.name);
  for (const breach of context.breaches) {
    const named = Object.keys(breach.coordinate ?? {});
    const missing = swept.filter((axis) => !named.includes(axis));
    const unknown = named.filter((axis) => !swept.includes(axis));
    if (missing.length === 0 && unknown.length === 0) continue;
    const wrong = [
      missing.length > 0 ? `lacks ${missing.join(", ")}` : null,
      unknown.length > 0 ? `names ${unknown.join(", ")}, which the run did not sweep` : null
    ]
      .filter(Boolean)
      .join(" and ");
    problems.push({
      code: "validate_breach_coordinate_mismatch",
      message: `Breach of invariant ${JSON.stringify(breach.invariant_id)} at seed ${breach.seed} has a coordinate that ${wrong} (swept: ${swept.join(", ") || "none"})`,
      next:
        swept.length > 0
          ? `set its coordinate to the iteration's \`parameters\` from guided-sim-run.json (${swept.map((axis) => `"${axis}": <value>`).join(", ")}), ${rerun}`
          : `drop its coordinate: the run swept no axis, ${rerun}`
    });
  }
}

function checkBreaches(
  context: AssessmentContext,
  rerun: string,
  problems: CommandError[],
  flowsPerIteration?: number
): void {
  const { invariants, breaches, engine_version } = context;
  const breached = new Set(breaches.map((breach) => breach.invariant_id));
  for (const inv of invariants) {
    if (inv.outcome === "breached" && !breached.has(inv.id)) {
      problems.push({
        code: "validate_breach_missing",
        message: `invariant ${JSON.stringify(inv.id)} is reported as breached but has no Breach`,
        next:
          `add a Breach with invariant_id ${JSON.stringify(inv.id)}, the seed it fired at, its replay command ` +
          `and its Causal Trace, ${rerun}`
      });
    }
  }

  const outcomes = new Map(invariants.map((inv) => [inv.id, inv.outcome]));
  for (const breach of breaches) {
    const id = JSON.stringify(breach.invariant_id);
    const what = `Breach of invariant ${id} at seed ${breach.seed}`;
    const outcome = outcomes.get(breach.invariant_id);
    if (outcome !== "breached") {
      problems.push({
        code: "validate_breach_invariant_mismatch",
        message:
          outcome === undefined
            ? `${what} names ${id}, which is not a reported invariant`
            : `${what} names ${id}, which is reported as ${outcome}`,
        next: `set the invariant_id of the Breach to a reported invariant whose outcome is "breached", ${rerun}`
      });
    }

    const replay = breachReplayCommand(engine_version, breach.seed, breach.coordinate, flowsPerIteration);
    if (!breach.replay_command?.trim()) {
      problems.push({
        code: "validate_breach_replay_missing",
        message: `${what} has no replay command`,
        next: `set its replay_command to \`${replay}\`, ${rerun}`
      });
    } else if (breach.replay_command !== replay) {
      problems.push({
        code: "validate_breach_replay_unpinned",
        message: `${what} has a replay command that is not the seed's replay against the pinned Engine ${engine_version}`,
        next: `set its replay_command to exactly \`${replay}\`, ${rerun}`
      });
    }

    const debug = `riptide ${debugArgs(breach.seed, breach.coordinate, flowsPerIteration)} --json`;
    if (!breach.causal_trace?.trim()) {
      problems.push({
        code: "validate_breach_causal_trace_missing",
        message: `${what} has no Causal Trace`,
        next: `replay the seed with \`${debug}\` and write its Causal Trace from data.log (see causal-trace.md), ${rerun}`
      });
    } else {
      if (!TICK_CITATION.test(breach.causal_trace)) {
        problems.push({
          code: "validate_breach_causal_trace_uncited",
          message: `${what} has a Causal Trace that cites no tick`,
          next:
            `cite the ticks from \`${debug}\` data.log as **T<n>** in its mechanism and timeline ` +
            `(see causal-trace.md), ${rerun}`
        });
      }
      const exercised = context.coverage.instructions.exercised;
      if (!exercised.some((instruction) => breach.causal_trace!.includes(instruction))) {
        problems.push({
          code: "validate_breach_causal_trace_uncited",
          message: `${what} has a Causal Trace that cites no transaction of an exercised instruction`,
          next:
            `cite the labelled transactions from \`${debug}\` data.log by instruction ` +
            `(${exercised.join(", ")}) and their outcomes (see causal-trace.md), ${rerun}`
        });
      }
    }
  }
}

async function checkReport(
  { dir, label, rerun }: CheckTarget,
  model: AssessmentModel | null,
  context: AssessmentContext | null,
  problems: CommandError[]
): Promise<void> {
  const digest = model?.assessment_digest ?? null;
  const raw = await readOptional(path.join(dir, COMPOSED_REPORT_FILE));
  if (raw === null) {
    problems.push({
      code: "validate_report_missing",
      message: `${COMPOSED_REPORT_FILE} not found in ${label}`,
      next: `compose ${COMPOSED_REPORT_FILE} from the Assessment Context and the Engine Output, ${rerun}`
    });
    return;
  }

  if (!checkSections(raw, COMPOSED_REPORT_FILE, REQUIRED_REPORT_SECTIONS, rerun, problems)) return;

  if (digest !== null && !sectionBody(raw, "Engine Output").includes(digest)) {
    problems.push({
      code: "validate_report_engine_output_unlinked",
      message: `${COMPOSED_REPORT_FILE} \`## Engine Output\` does not cite the assessment digest ${digest}`,
      next: `put the Engine-rendered assessment.md under \`## Engine Output\` with its assessment digest, ${rerun}`
    });
  }

  // The Engine's markdown is a deterministic render of the digest-checked
  // model, so the gate rebuilds it and requires it unchanged: the composed
  // report can add sections around it but not reword its verdict or findings.
  if (model !== null) {
    const rendered = renderAssessmentMarkdown(model, generateAssessmentNarrative(model));
    if (!raw.slice(raw.indexOf("## Engine Output")).includes(rendered)) {
      problems.push({
        code: "validate_report_engine_output_edited",
        message: `${COMPOSED_REPORT_FILE} \`## Engine Output\` does not hold the Engine-rendered markdown for ${ENGINE_OUTPUT_FILE} unchanged`,
        next: `put the markdown \`riptide assess\` rendered for this ${ENGINE_OUTPUT_FILE} under \`## Engine Output\` verbatim, after its digest line; add commentary in the sections above it, ${rerun}`
      });
    }
  }

  if (context !== null && context.breaches.length > 0) {
    checkBreachesSection(raw, context, rerun, problems, model?.reproduction.flows_per_iteration);
  }

  const listed = sectionBody(raw, "Invariants");
  for (const inv of context?.invariants ?? []) {
    if (!listed.includes(inv.id)) {
      problems.push({
        code: "validate_report_invariant_unlisted",
        message: `${COMPOSED_REPORT_FILE} \`## Invariants\` does not name invariant ${JSON.stringify(inv.id)}`,
        next: `list ${JSON.stringify(inv.id)} under \`## Invariants\` with its provenance, Firing Check result and outcome, ${rerun}`
      });
    }
  }
}

/** With a Breach, `## Breaches` sits between `## Invariants` and `## Engine Output` and lists every replay command. */
function checkBreachesSection(
  markdown: string,
  context: AssessmentContext,
  rerun: string,
  problems: CommandError[],
  flowsPerIteration?: number
): void {
  const headings = reportHeadings(markdown);
  const at = headings.indexOf("Breaches");
  if (at === -1) {
    problems.push({
      code: "validate_report_section_missing",
      message: `${COMPOSED_REPORT_FILE} has no \`## Breaches\` section, but the Assessment Context reports a Breach`,
      next: `add \`## Breaches\` between \`## Invariants\` and \`## Engine Output\`, ${rerun}`
    });
    return;
  }
  if (!(at > headings.indexOf("Invariants") && at < headings.indexOf("Engine Output"))) {
    problems.push({
      code: "validate_report_section_order",
      message: `${COMPOSED_REPORT_FILE} \`## Breaches\` must sit between \`## Invariants\` and \`## Engine Output\``,
      next: `move \`## Breaches\` after \`## Invariants\` and before \`## Engine Output\`, ${rerun}`
    });
  }
  const listed = sectionBody(markdown, "Breaches");
  for (const breach of context.breaches) {
    const replay = breachReplayCommand(context.engine_version, breach.seed, breach.coordinate, flowsPerIteration);
    if (!listed.includes(replay)) {
      problems.push({
        code: "validate_report_breach_unlisted",
        message: `${COMPOSED_REPORT_FILE} \`## Breaches\` does not give the replay command for the Breach of ${JSON.stringify(breach.invariant_id)} at seed ${breach.seed}`,
        next: `list the Breach under \`## Breaches\` with its replay command \`${replay}\` and its Causal Trace, ${rerun}`
      });
    }
  }
}

/**
 * Parse an agent-written JSON file against its versioned schema. Problems are
 * coded `<prefix>_malformed`, `<prefix>_schema_unsupported` and
 * `<prefix>_schema_invalid`, the last once per failing field.
 */
export function parseVersioned<T>(
  raw: string,
  file: string,
  version: string,
  schema: z.ZodType<T>,
  prefix: string,
  rerun: string,
  problems: CommandError[]
): T | null {
  const parsed = parseJson(raw);
  if (parsed === undefined) {
    problems.push({
      code: `${prefix}_malformed`,
      message: `${file} is not valid JSON`,
      next: `rewrite ${file} as one JSON object, ${rerun}`
    });
    return null;
  }
  const found = isRecord(parsed) ? parsed.schema_version : undefined;
  if (found !== version) {
    problems.push({
      code: `${prefix}_schema_unsupported`,
      message: `${file} schema_version is ${JSON.stringify(found ?? null)}, expected ${JSON.stringify(version)}`,
      next: `set schema_version to ${JSON.stringify(version)} and match its shape, ${rerun}`
    });
    return null;
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      problems.push({
        code: `${prefix}_schema_invalid`,
        message: `${file} ${field}: ${issue.message}`,
        next: `fix ${field} in ${file}, ${rerun}`
      });
    }
    return null;
  }
  return result.data;
}

/** Every unexercised instruction and actor must be the subject of a Gap. */
export function checkGapsCover(
  instructions: string[],
  actors: string[],
  gaps: Array<{ subject: string }>,
  rerun: string,
  problems: CommandError[]
): void {
  const gapSubjects = new Set(gaps.map((gap) => gap.subject));
  const uncovered = [
    ...instructions.map((name) => ({ kind: "instruction", name })),
    ...actors.map((name) => ({ kind: "actor", name }))
  ];
  for (const { kind, name } of uncovered) {
    if (!gapSubjects.has(name)) {
      problems.push({
        code: "validate_gap_missing",
        message: `${kind} ${JSON.stringify(name)} was not exercised but has no Gap`,
        next: `add a Gap with subject ${JSON.stringify(name)}, its reason and what would unblock it, ${rerun}`
      });
    }
  }
}

/**
 * Check that a composed report carries every `required` `## ` section, opening
 * with the first and in the given order. Returns false when a section is missing.
 */
export function checkSections(
  markdown: string,
  file: string,
  required: readonly string[],
  rerun: string,
  problems: CommandError[]
): boolean {
  const headings = reportHeadings(markdown);
  const positions = required.map((section) => headings.indexOf(section));
  const missing = required.filter((_, index) => positions[index] === -1);
  for (const section of missing) {
    problems.push({
      code: "validate_report_section_missing",
      message: `${file} has no \`## ${section}\` section`,
      next: `add the \`## ${section}\` section to ${file}, ${rerun}`
    });
  }
  if (missing.length > 0) return false;

  const inOrder = positions[0] === 0 && positions.every((pos, i) => i === 0 || pos > positions[i - 1]!);
  if (!inOrder) {
    problems.push({
      code: "validate_report_section_order",
      message: `${file} sections must open with ${required.map((s) => `\`## ${s}\``).join(", then ")}`,
      next: `reorder ${file} so the ${required[0]} comes first, ${rerun}`
    });
  }
  return true;
}

export function reportHeadings(markdown: string): string[] {
  return [...markdown.matchAll(/^## (.+?)\s*$/gm)].map((match) => match[1]!);
}

/** The text from a `## ` heading up to the next heading of the same level, or the end. */
export function sectionBody(markdown: string, section: string): string {
  const start = markdown.search(new RegExp(`^## ${section}\\s*$`, "m"));
  if (start === -1) return "";
  const rest = markdown.slice(start).replace(/^.*\n?/, "");
  const end = rest.search(/^## /m);
  return end === -1 ? rest : rest.slice(0, end);
}

function counts(value: { exercised: string[]; not_exercised: string[] }): {
  exercised: number;
  not_exercised: number;
} {
  return { exercised: value.exercised.length, not_exercised: value.not_exercised.length };
}

export async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return null;
    throw err;
  }
}

export function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
