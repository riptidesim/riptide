// `riptide delta <previous-dir> <current-dir>` — the deterministic comparison
// of two Assessments of the same declared region. The Skill copies `data.delta`
// into the rerun's Assessment Context; `riptide validate` recomputes it.
// `data.breaches` beside it says which Breaches were added, fixed or unchanged
// at each tested value.

import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { Command } from "commander";

import { breachTable, compareBreaches, type BreachComparison } from "../assess/breach-table.js";
import {
  computeDelta,
  loadAssessment,
  programDifference,
  regionDifferences,
  regionOf,
  sameRegion,
  testedChanges,
  type Delta
} from "../assess/delta.js";
import { BLOCKER_REPORT_FILE, OUT_OF_SCOPE_NOTE_FILE } from "../assess/outputs.js";
import { renderDeltaHtml } from "../assess/render-delta-html.js";
import {
  errorEnvelope,
  oneLineMessage,
  renderEnvelope,
  resolveCommandIO,
  successEnvelope,
  type CommandError,
  type CommandIO
} from "../contract/index.js";

/** The exit code of `--fail-on-added-breach` when the comparison ran and did not come out clean. */
export const BREACH_ADDED_EXIT_CODE = 3;

export interface DeltaOptions {
  html?: string;
  failOnAddedBreach?: boolean;
  json?: boolean;
}

export function createDeltaCommand(deps: CommandIO = {}): Command {
  return new Command("delta")
    .description("Compare an Assessment with the previous Assessment of the same region in the Workspace")
    .argument("<previous-dir>", "Directory of the previous Assessment")
    .argument("<current-dir>", "Directory of the Assessment that reruns its region")
    .option("--html <file>", "Also write the comparison as one self-contained HTML page")
    .option(
      "--fail-on-added-breach",
      `Exit ${BREACH_ADDED_EXIT_CODE} when a Breach was added, or when a result can no longer be judged; for CI that reruns an Assessment`,
      false
    )
    .option("--json", "Emit the result as a command envelope", false)
    .action(async (previous: string, current: string, options: DeltaOptions) => {
      const exitCode = await runDelta(previous, current, options, deps);
      process.exitCode = exitCode;
    });
}

export async function runDelta(
  previousDir: string,
  currentDir: string,
  options: DeltaOptions,
  deps: CommandIO = {}
): Promise<number> {
  const { stdout, stderr, cwd } = resolveCommandIO(deps);
  const labelOf = (dir: string) => path.relative(cwd, path.resolve(cwd, dir)) || ".";
  const previousLabel = labelOf(previousDir);
  const currentLabel = labelOf(currentDir);
  const rerun = `then rerun \`riptide delta ${previousLabel} ${currentLabel} --json\``;

  const fail = (error: CommandError, data?: Record<string, unknown>, exitCode = 1): number => {
    if (options.json) stdout(renderEnvelope(errorEnvelope("delta", error, data)));
    else stderr(`riptide delta: ${error.message}\n  next: ${error.next}\n`);
    return exitCode;
  };

  try {
    if (path.resolve(cwd, previousDir) === path.resolve(cwd, currentDir)) {
      return fail({
        code: "delta_same_assessment",
        message: `${previousLabel} is compared with itself`,
        next: "pass the previous Assessment's directory first and the rerun's directory second"
      });
    }

    for (const [dir, label] of [[previousDir, previousLabel], [currentDir, currentLabel]] as const) {
      const kind = shortCircuitOutput(path.resolve(cwd, dir));
      if (kind === null) continue;
      return fail({
        code: "delta_not_an_assessment",
        message: `${label} holds ${kind}, not an Assessment: nothing ran there, so there is no result to compare`,
        next: `resolve what it names, deliver an Assessment of the same region, ${rerun}`
      });
    }

    const [previous, current] = await Promise.all([
      loadAssessment(path.resolve(cwd, previousDir), previousLabel, rerun),
      loadAssessment(path.resolve(cwd, currentDir), currentLabel, rerun)
    ]);
    if (!previous.ok || !current.ok) {
      const invalid = previous.ok ? currentLabel : previousLabel;
      const problems = [...(previous.ok ? [] : previous.problems), ...(current.ok ? [] : current.problems)];
      return fail(
        {
          code: "delta_assessment_invalid",
          message: `${invalid} is not a complete Assessment: ${problems[0]!.message}`,
          next: problems[0]!.next
        },
        { problems }
      );
    }

    const before = previous.assessment;
    const after = current.assessment;
    const otherProgram = programDifference(before, after);
    if (otherProgram !== null) {
      return fail({
        code: "delta_program_mismatch",
        message: oneLineMessage(`${currentLabel} is not an Assessment of the same program as ${previousLabel}: ${otherProgram}`),
        next: "compare two Assessments of one program, or deliver this one as the program's first, with no Delta"
      });
    }
    if (!sameRegion(before, after)) {
      return fail(
        {
          code: "delta_region_mismatch",
          message: oneLineMessage(
            `${currentLabel} ran a different region from ${previousLabel} (${regionDifferences(before, after).join("; ")}); a Delta compares one region only`
          ),
          next:
            `rerun the region the previous Assessment declared (its Depth, sweep axes, values, seeds and flows per run), ` +
            `or deliver ${currentLabel} as the first Assessment of a new region, with no Delta`
        },
        { previous_region: regionOf(before), current_region: regionOf(after) }
      );
    }

    const delta = computeDelta(before, after);
    const table = breachTable(after.model, after.context);
    const comparison = compareBreaches(breachTable(before.model, before.context), table);
    const changed = testedChanges(before, after);
    if (options.html) {
      const page = renderDeltaHtml({
        previous: before,
        current: after,
        table,
        comparison,
        delta,
        programChanged: changed.program_changed,
        simulationChanged: changed.simulation_changed
      });
      await writeFile(path.resolve(cwd, options.html), page, "utf8");
    }
    const data = {
      schema_version: "delta-cli.v1",
      previous: { assessment_dir: previousLabel, assessment_digest: before.model.assessment_digest },
      current: { assessment_dir: currentLabel, assessment_digest: after.model.assessment_digest },
      region: regionOf(after),
      ...changed,
      delta,
      breaches: comparison,
      ...(options.html ? { html: path.relative(cwd, path.resolve(cwd, options.html)) } : {})
    };
    if (!options.json) stdout(renderHuman(previousLabel, currentLabel, delta, comparison));

    const { added, not_judged } = comparison.summary;
    if (options.failOnAddedBreach && added + not_judged > 0) {
      const named = comparison.changes
        .filter((change) => change.change === "added" || change.change === "not_judged")
        .map((change) => `${change.invariant} at ${change.value} (${change.current})`);
      return fail(
        {
          code: added > 0 ? "delta_breach_added" : "delta_breach_not_judged",
          message: oneLineMessage(
            `${added} added and ${not_judged} no longer comparable since ${previousLabel}: ${named.join("; ")}`
          ),
          next: "replay each one at its seed with `riptide sim debug`, then fix the program or, if the change is intended, deliver a new Assessment"
        },
        data,
        BREACH_ADDED_EXIT_CODE
      );
    }
    if (options.json) stdout(renderEnvelope(successEnvelope("delta", data)));
    return 0;
  } catch (error) {
    const failure: CommandError = {
      code: "delta_failed",
      message: oneLineMessage(error instanceof Error ? error.message : String(error)),
      next: `check that both Assessment directories and their files are readable, ${rerun}`
    };
    if (options.json) stdout(renderEnvelope(errorEnvelope("delta", failure)));
    else stderr(`riptide delta: ${failure.message}\n  next: ${failure.next}\n`);
    return 2;
  }
}

/** The output a directory holds when it is not an Assessment, or null. */
function shortCircuitOutput(dir: string): string | null {
  if (existsSync(path.join(dir, BLOCKER_REPORT_FILE))) return "a Blocker Report";
  if (existsSync(path.join(dir, OUT_OF_SCOPE_NOTE_FILE))) return "an Out-of-Scope Note";
  return null;
}

function renderHuman(previous: string, current: string, delta: Delta, { summary, changes }: BreachComparison): string {
  const list = (items: string[]) => (items.length > 0 ? items.join(", ") : "none");
  return [
    `riptide delta: ${previous} → ${current}`,
    `  breaches: ${summary.added} added, ${summary.fixed} fixed, ${summary.unchanged} unchanged, ${summary.not_judged} not judged`,
    ...changes
      .filter((change) => change.change !== "unchanged")
      .map((change) => `  ${change.change} ${change.invariant} at ${change.value}: ${change.previous} → ${change.current}`),
    ...delta.metric_moves.map(
      (move) => `  ${move.metric}: ${JSON.stringify(move.previous)} → ${JSON.stringify(move.current)}`
    ),
    `  gaps opened: ${list(delta.gaps_opened)}`,
    `  gaps closed: ${list(delta.gaps_closed)}`,
    `  new instructions: ${list(
      delta.new_instructions.map((entry) => `${entry.instruction} (${entry.exercised ? "exercised" : "not exercised"})`)
    )}`,
    ""
  ].join("\n");
}
