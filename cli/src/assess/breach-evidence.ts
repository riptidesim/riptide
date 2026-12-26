// Holds what an Assessment Context says about each invariant to what the run
// recorded in the Engine Output. Evidence only ever contradicts a claim: where
// the Engine Output does not say which invariant broke, the claim is reported
// as not judged, the way Coverage treats a run that did not record what it sent.

import type { CommandError } from "../contract/index.js";
import { breachTable, outcomesOf } from "./breach-table.js";
import { ASSESSMENT_CONTEXT_FILE, breachReplayCommand, type AssessmentContext } from "./context.js";
import type { AssessmentModel } from "./model.js";

/** Where something broke: `at oracle_price 90 in 2 of 2 runs`. */
interface Break {
  where: string;
  /** The first run that broke here, when the Engine Output names it. */
  seed?: string;
  coordinate?: Record<string, number>;
}

/** Refuse a break the Assessment does not report, and a Breach the run does not show. */
export function checkBreachEvidence(
  model: AssessmentModel,
  context: AssessmentContext,
  rerun: string,
  problems: CommandError[]
): void {
  checkUnreported(model, context, rerun, problems);
  checkUnevidenced(model, context, rerun, problems);
}

/** Invariants reported as held that the Engine Output cannot confirm at every tested value. */
export function heldNotJudged(model: AssessmentModel, context: AssessmentContext): string[] {
  const held = new Set(context.invariants.filter((entry) => entry.outcome === "held").map((entry) => entry.id));
  return breachTable(model, context)
    .rows.filter((row) => held.has(row.invariant) && row.cells.some((cell) => cell.state !== "held"))
    .map((row) => row.invariant)
    .sort();
}

function checkUnreported(
  model: AssessmentModel,
  context: AssessmentContext,
  rerun: string,
  problems: CommandError[]
): void {
  const reported = new Map(context.invariants.map((entry) => [entry.id, entry]));
  const named = brokenInvariants(model);
  for (const [invariant, breaks] of named) {
    const entry = reported.get(invariant);
    if (entry?.outcome === "breached") continue;
    // Without a Firing Check the only outcome the gate takes is a Gap, and it has to have one.
    if (entry?.outcome === "gap" && entry.firing_check !== "fired") continue;
    const id = JSON.stringify(invariant);
    const claim = entry ? `reports invariant ${id} as ${entry.outcome === "gap" ? "a Gap" : entry.outcome}` : `leaves out invariant ${id}`;
    const first = breaks.find((entry) => entry.seed !== undefined);
    const replay = first
      ? `, with seed ${first.seed} and replay command \`${breachReplayCommand(context.engine_version, first.seed!, first.coordinate, model.reproduction.flows_per_iteration)}\``
      : ", with the seed and parameters of an iteration in guided-sim-run.json whose invariant_fires names it";
    problems.push({
      code: "validate_breach_unreported",
      message: `${ASSESSMENT_CONTEXT_FILE} ${claim}, but the run shows it broke ${list(breaks)}`,
      next: `report ${id} as "breached" and add its Breach${replay}, ${rerun}`
    });
  }

  if (named.size > 0 || outcomesOf(model) || context.breaches.length > 0) return;
  // The one that broke may be the one already named as a Gap.
  if (context.invariants.some((entry) => entry.outcome === "gap")) return;
  const breaks = brokenCells(model);
  if (breaks.length === 0) return;
  problems.push({
    code: "validate_breach_unreported",
    message: `${ASSESSMENT_CONTEXT_FILE} reports no Breach, but the run shows an invariant broke ${list(breaks)}`,
    next:
      "find the iterations in guided-sim-run.json whose invariant_fires is not empty, report each invariant they name " +
      `as "breached" and add its Breach, ${rerun}`
  });
}

function checkUnevidenced(
  model: AssessmentModel,
  context: AssessmentContext,
  rerun: string,
  problems: CommandError[]
): void {
  const outcomes = outcomesOf(model);
  const axes = (model.surface?.axes ?? []).map((axis) => axis.name);
  const named = brokenInvariants(model);
  for (const breach of context.breaches) {
    const coordinate = breach.coordinate ?? {};
    // A coordinate over other axes is refused on its own.
    if (axes.length !== Object.keys(coordinate).length || axes.some((axis) => coordinate[axis] === undefined)) continue;
    const at = axes.length > 0 ? ` at ${place(coordinate, axes)}` : "";
    const found = outcomes ? shownBy(outcomes, breach.invariant_id, breach.seed, coordinate) : shownByCells(model, coordinate);
    if (found === null) continue;
    const id = JSON.stringify(breach.invariant_id);
    const elsewhere = named.get(breach.invariant_id);
    const shows =
      found === "nothing"
        ? "but the run shows no invariant broke there"
        : found === "untested"
          ? null
          : found === "other-seed"
            ? "but the run shows it broke there at another seed"
            : elsewhere
              ? `but the run shows it broke only ${list(elsewhere)}`
              : "but the run shows it never broke";
    problems.push({
      code: "validate_breach_unevidenced",
      message: `${ASSESSMENT_CONTEXT_FILE} reports a Breach of invariant ${id} at seed ${breach.seed}${at}${shows ? `, ${shows}` : ", a value the run did not test"}`,
      next:
        "take the Breach's invariant, seed and coordinate from an iteration in guided-sim-run.json whose invariant_fires " +
        `names it, or drop the Breach and report the invariant's real outcome, ${rerun}`
    });
  }
}

/** What contradicts a Breach: the run tested the value and it did not break there. Null when nothing does. */
type Contradiction = "untested" | "held" | "other-seed" | "nothing" | null;

function shownBy(
  outcomes: NonNullable<ReturnType<typeof outcomesOf>>,
  invariant: string,
  seed: string,
  coordinate: Record<string, number>
): Contradiction {
  const value = outcomes.values.find((entry) => outcomes.axes.every((axis) => entry.coordinate[axis] === coordinate[axis]));
  if (!value) return "untested";
  const broke = value.broke.find((entry) => entry.invariant === invariant);
  if (!broke) return "held";
  // Only the first seed is recorded, so it settles the matter when it is the only one.
  return broke.runs === 1 && broke.seed !== seed ? "other-seed" : null;
}

function shownByCells(model: AssessmentModel, coordinate: Record<string, number>): Contradiction {
  const { surface } = model;
  if (!surface || surface.axes.some((axis) => axis.binning.method !== "value")) return null;
  const cell = surface.cells.find((entry) =>
    entry.coords.every((coord) => {
      const axis = surface.axes.find((candidate) => candidate.name === coord.axis)!;
      return axis.bins[coord.bin_index]!.value === coordinate[axis.name];
    })
  );
  if (!cell) return "untested";
  return cell.invariant_failure_rate === 0 ? "nothing" : null;
}

/**
 * The invariants the Engine Output shows broke. A check after a flow step that
 * found a break always counts; one that found none proves nothing, since the
 * check at the end of the run may still have.
 */
function brokenInvariants(model: AssessmentModel): Map<string, Break[]> {
  const broken = new Map<string, Break[]>();
  const outcomes = outcomesOf(model);
  for (const value of outcomes?.values ?? []) {
    for (const { invariant, runs, seed } of value.broke) {
      const at = outcomes!.axes.length > 0 ? `at ${place(value.coordinate, outcomes!.axes)} ` : "";
      const entry = { where: `${at}in ${runs} of ${value.runs} runs`, seed, coordinate: value.coordinate };
      broken.set(invariant, [...(broken.get(invariant) ?? []), entry]);
    }
  }
  if (outcomes) return broken;
  for (const check of model.scope.step_checks ?? []) {
    if (check.breached_runs > 0) broken.set(check.invariant, [{ where: `in ${check.breached_runs} of ${check.runs} runs` }]);
  }
  return broken;
}

/** The tested values where some invariant broke, when the Engine Output does not say which. */
function brokenCells(model: AssessmentModel): Break[] {
  const { surface } = model;
  if (!surface) return [];
  return surface.cells
    .filter((cell) => cell.invariant_failure_rate > 0)
    .map((cell) => {
      const at = cell.coords.map((coord) => {
        const axis = surface.axes.find((entry) => entry.name === coord.axis)!;
        return `${axis.name} ${axis.bins[coord.bin_index]!.label}`;
      });
      return { where: `at ${at.join(", ")} in ${Math.round(cell.invariant_failure_rate * cell.run_count)} of ${cell.run_count} runs` };
    });
}

function place(coordinate: Record<string, number>, axes: string[]): string {
  return axes.map((axis) => `${axis} ${coordinate[axis]}`).join(", ");
}

function list(breaks: Break[]): string {
  const shown = breaks.slice(0, 4).map((entry) => entry.where);
  if (breaks.length > shown.length) shown.push(`at ${breaks.length - shown.length} more tested values`);
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}
