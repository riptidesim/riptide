// Holds what an Assessment Context says about each invariant to what the run
// recorded in the Engine Output. Evidence only ever contradicts a claim: where
// the Engine Output does not say which invariant broke, the claim is reported
// as not judged, the way Coverage treats a run that did not record what it sent.

import type { CommandError } from "../contract/index.js";
import { breachTable } from "./breach-table.js";
import { ASSESSMENT_CONTEXT_FILE, breachReplayCommand, type AssessmentContext } from "./context.js";
import { engineEvidence, type EngineEvidence } from "./evidence.js";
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
  const engine = engineEvidence(model);
  checkUnreported(engine, model, context, rerun, problems);
  checkUnevidenced(engine, context, rerun, problems);
}

/** The invariants an Assessment Context reports as held: those the run shows held at every tested value, and the rest. */
export function heldClaims(model: AssessmentModel, context: AssessmentContext): { held: string[]; not_judged: string[] } {
  const claimed = new Set(context.invariants.filter((entry) => entry.outcome === "held").map((entry) => entry.id));
  const rows = breachTable(model, context).rows.filter((row) => claimed.has(row.invariant));
  const names = (held: boolean) =>
    rows
      .filter((row) => (row.verdict === "held") === held)
      .map((row) => row.invariant)
      .sort();
  return { held: names(true), not_judged: names(false) };
}

function checkUnreported(
  engine: EngineEvidence,
  model: AssessmentModel,
  context: AssessmentContext,
  rerun: string,
  problems: CommandError[]
): void {
  const reported = new Map(context.invariants.map((entry) => [entry.id, entry]));
  const named = brokenInvariants(engine);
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

  if (named.size > 0 || context.breaches.length > 0) return;
  // An invariant without a Firing Check can only be a Gap. Where that is all of
  // them, nothing is claimed that the break could contradict.
  const open = context.invariants.filter((entry) => entry.outcome === "gap" && entry.firing_check !== "fired");
  if (open.length > 0 && open.length === context.invariants.length) return;
  const breaks = unnamedBreaks(engine);
  if (breaks.length === 0) return;
  problems.push({
    code: "validate_breach_unreported",
    message: `${ASSESSMENT_CONTEXT_FILE} reports no Breach, but the run shows an invariant broke ${list(breaks)}`,
    next:
      model.surface !== null && !engine.named
        ? "run `riptide sim surface` on that run again with this Engine, then `riptide assess`, so the Engine Output names the invariant that broke; " +
          `then report it as "breached" with its Breach, or as a Gap where its Firing Check does not fire, ${rerun}`
        : "find the iterations in guided-sim-run.json whose invariant_fires is not empty or whose error says one was violated, report each invariant they name " +
          `as "breached" and add its Breach, ${rerun}`
  });
}

function checkUnevidenced(engine: EngineEvidence, context: AssessmentContext, rerun: string, problems: CommandError[]): void {
  const { axes } = engine;
  const named = brokenInvariants(engine);
  for (const breach of context.breaches) {
    const coordinate = breach.coordinate ?? {};
    // A coordinate over other axes is refused on its own.
    if (axes.length !== Object.keys(coordinate).length || axes.some((axis) => coordinate[axis] === undefined)) continue;
    const at = axes.length > 0 ? ` at ${place(coordinate, axes)}` : "";
    const found = contradiction(engine, breach.invariant_id, breach.seed, coordinate);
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
function contradiction(
  engine: EngineEvidence,
  invariant: string,
  seed: string,
  coordinate: Record<string, number>
): "untested" | "held" | "other-seed" | "nothing" | null {
  if (engine.values.some((value) => value.coordinate === null && engine.axes.length > 0)) return null;
  const value = engine.values.find((entry) => engine.axes.every((axis) => entry.coordinate![axis] === coordinate[axis]));
  if (!value) return "untested";
  if (!engine.named) return value.broken === 0 ? "nothing" : null;
  const result = value.results.get(invariant);
  // A record that is not complete leaves out one of the simulation's own that never broke; a value whose counts do not add up names none.
  if (result === undefined) return value.broken === 0 || value.results.size > 0 ? "held" : null;
  if (result.broke === 0) return "held";
  // Only the first seed is recorded, so it settles the matter when it is the only one.
  return result.broke === 1 && result.seed !== seed ? "other-seed" : null;
}

/** The invariants the Engine Output shows broke, and where. */
function brokenInvariants(engine: EngineEvidence): Map<string, Break[]> {
  const broken = new Map<string, Break[]>();
  for (const value of engine.values) {
    for (const [invariant, { broke, seed }] of value.results) {
      if (broke === 0) continue;
      const at = value.coordinate ? `at ${place(value.coordinate, engine.axes)} ` : "";
      const entry = {
        where: `${at}in ${broke} of ${value.runs} runs`,
        ...(seed !== null ? { seed } : {}),
        coordinate: value.coordinate ?? {}
      };
      broken.set(invariant, [...(broken.get(invariant) ?? []), entry]);
    }
  }
  if (engine.named) return broken;
  for (const [invariant, { runs, of }] of engine.unplaced) broken.set(invariant, [{ where: `in ${runs} of ${of} runs` }]);
  return broken;
}

/** Where some invariant broke and the Engine Output does not say which, runs it places at no tested value included. */
function unnamedBreaks(engine: EngineEvidence): Break[] {
  const placed = engine.values.reduce((sum, value) => sum + (value.broken ?? 0), 0);
  const elsewhere = engine.broken.runs - placed;
  const breaks = engine.values
    .filter((value) => (value.broken ?? 0) > 0)
    .map((value) => {
      const at = engine.axes.length === 1 ? `at ${engine.axes[0]} ${value.label} ` : engine.axes.length > 1 ? `at ${value.label} ` : "";
      return { where: `${at}in ${value.broken} of ${value.runs} runs` };
    });
  if (elsewhere > 0) breaks.push({ where: `in ${elsewhere} of ${engine.broken.of} runs that no tested value accounts for` });
  return breaks;
}

function place(coordinate: Record<string, number>, axes: string[]): string {
  return axes.map((axis) => `${axis} ${coordinate[axis]}`).join(", ");
}

function list(breaks: Break[]): string {
  const shown = breaks.slice(0, 4).map((entry) => entry.where);
  if (breaks.length > shown.length) shown.push(`at ${breaks.length - shown.length} more tested values`);
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}
