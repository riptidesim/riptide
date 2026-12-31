import type {
  RiskSurfaceAxis,
  RiskSurfaceCell,
  RiskSurfaceDocument
} from "../campaign/surface.js";

import { cliPackageVersion } from "../version.js";
import { breachTable, type BreachRow, type BreachTable, type Cell } from "./breach-table.js";
import { breachReplayCommand, type AssessmentContext } from "./context.js";
import {
  allOf,
  anyOf,
  code,
  commandBlock,
  escapeHtml,
  html,
  joined,
  Markup,
  plural,
  readBrandAsset,
  renderPage,
  RIPTIDE_LOGO,
  trusted
} from "./html-page.js";
import { sameCoordinate } from "./evidence.js";
import type { AssessmentModel } from "./model.js";

/**
 * The HTML report. The first screen says what broke, at which tested value and
 * how to replay it; below it come the results per tested value, each Breach,
 * the Gaps, and the Engine's full `assessment.md` in a closed section. What
 * held, broke or was not judged is read from the table, never worked out here.
 *
 * It is a rendering of `assessment.json` and, once written, the Assessment
 * Context. It is outside the byte-hash gate, so it can change without moving a
 * digest, but it is pure: equal inputs give equal bytes.
 */
export interface RenderAssessmentHtmlOptions {
  /** The Assessment Context; without it the page says its Firing Checks and Gaps are not in yet. */
  context?: AssessmentContext | null;
  /** Open with the full-page brand cover and print dark: the source of `assessment.pdf`. */
  cover?: boolean;
}

export function renderAssessmentHtml(
  markdown: string,
  model: AssessmentModel,
  options: RenderAssessmentHtmlOptions = {}
): string {
  const context = options.context ?? null;
  const table = breachTable(model, context);
  return renderPage({
    title: `${model.protocol.name} Assessment`,
    styles: `${ENGINE_STYLES}${options.cover ? COVER_STYLES : ""}`,
    ...(options.cover ? { theme: "dark" as const, before: coverPage(model) } : {}),
    body: [
      ...verdictSection(model, context, table),
      ...resultsSection(model, table, context),
      ...breachesSection(model, context),
      ...gapsSection(model, context),
      ...invariantsSection(context, table),
      ...scopeSection(model, context),
      ...rerunSection(model),
      engineOutputSection(markdown, model, options.cover === true)
    ]
  });
}

// ---------------------------------------------------------------------------
// First screen
// ---------------------------------------------------------------------------

const VERDICT_WORDS: Record<AssessmentModel["verdict"]["value"], string> = {
  ready_to_send: "ready to send",
  needs_guided_sim: "needs more simulation",
  needs_campaign_tuning: "needs parameter tuning",
  needs_fix: "needs a program fix",
  blocked: "blocked",
  unsupported: "not supported"
};

function verdictSection(model: AssessmentModel, context: AssessmentContext | null, table: BreachTable): Markup[] {
  const broke = table.rows.filter((row) => row.verdict === "broke");
  const facts: Array<[string, string | Markup]> = [
    ...(table.axes.length > 0
      ? ([["Tested", `${plural(table.values.length, "value")} of ${table.axes.join(" and ")}`]] as Array<[string, string]>)
      : []),
    ["Runs", runsFact(model, table)],
    ...(context
      ? ([
          ["Instructions exercised", ratio(context.coverage.instructions)],
          ["Not tested", html`<a href="#gaps">${plural(context.gaps.length, "Gap")}</a>`]
        ] as Array<[string, string | Markup]>)
      : []),
    ["Engine verdict", `${VERDICT_WORDS[model.verdict.value]} (${model.verdict.source})`]
  ];
  return [
    html`<p class="subject">Assessment of <strong>${model.protocol.name}</strong></p>`,
    ...headline(model, context, table, broke),
    ...claim(model),
    ...(broke.length > 0 ? firstReplay(model, context, table, broke[0]!) : []),
    html`<dl class="facts">${facts.map(([term, value]) => html`<div><dt>${term}</dt><dd>${value}</dd></div>`)}</dl>`,
    html`<p class="note">This is simulation evidence for the values and seeds listed here, not audit signoff. A value that is not listed was not tested.</p>`
  ];
}

/** The Assessment's own summary, when someone wrote one; the Engine's default restates the region. */
function claim(model: AssessmentModel): Markup[] {
  const text = model.risk_plan.target_claim;
  return /^Bounded (simulation-evidence|correctness) claim/.test(text) ? [] : [html`<p>In the Assessment's words: ${prose(text)}</p>`];
}

type Tone = "bad" | "warn" | "quiet";

function opening(tone: Tone, state: string, title: string, ...lede: Array<string | Markup>): Markup[] {
  return [
    html`<p class="state ${tone}">${state}</p>`,
    html`<h1>${title}</h1>`,
    ...lede.filter((entry) => entry !== "").map((entry) => (entry instanceof Markup ? entry : html`<p class="lede">${entry}</p>`))
  ];
}

function headline(model: AssessmentModel, context: AssessmentContext | null, table: BreachTable, broke: BreachRow[]): Markup[] {
  const open = table.rows.filter((row) => row.verdict === "not-judged");
  if (broke.length > 0) {
    const first = Math.min(...broke.map((row) => row.cells.findIndex((cell) => cell.state === "broke")));
    // "First" needs these invariants to have held at every value before it.
    const heldBefore = table.values
      .slice(0, first)
      .every((value, index) => !value.broke && broke.every((row) => row.cells[index]!.state === "held"));
    const where = table.axes.length === 1 && heldBefore ? `, first at ${table.axes[0]} ${table.values[first]!.label}` : "";
    const partly = broke.some((row) => row.cells.some((cell) => cell.state === "not-judged"));
    const rest =
      open.length > 0 ? `; ${open.length} more not fully judged` : partly ? "; some results not judged" : "";
    return opening(
      "bad",
      context ? "Breach" : "An invariant fired",
      `${plural(broke.length, "invariant")} ${context ? "broke" : "fired"}${where}${rest}`,
      html`<ul class="lede">${broke.map((row) => html`<li>${code(row.invariant)} ${breakRange(row, table)}</li>`)}</ul>`,
      elsewhere(table)
    );
  }

  if (table.broken.runs > 0) {
    return opening(
      "bad",
      "An invariant fired",
      `An invariant fired in ${table.broken.runs} of ${table.broken.of} runs`,
      `This Assessment does not record which one.${table.axes.length > 0 ? " The table below shows where." : ""}`
    );
  }

  if (table.unreadable !== null) {
    return opening(
      "warn",
      "Not readable",
      `This Assessment's record of ${table.unreadable} could not be read`,
      "So this page cannot say whether any invariant broke. Assess the run again to write a whole record."
    );
  }

  const run = model.correctness?.guided_sim;
  const unexpected = run ? run.unexpected_errors : 0;
  const failures = unexpected > 0 ? `${plural(unexpected, "transaction")} failed unexpectedly; the Engine Output at the end of this page names the flows.` : "";
  const recorded = table.values.every((value) => value.broke === false);
  if (context === null) {
    return opening(
      "warn",
      "Not judged yet",
      recorded ? "No invariant fired, and none is judged yet" : "No invariant is judged yet",
      "Whether each one could have fired is settled by its Firing Check, which this page does not have yet.",
      failures
    );
  }

  const everywhere = table.axes.length > 0 ? ` at all ${table.values.length} tested values` : "";
  const held = table.rows.filter((row) => row.verdict === "held");
  if (table.verdict === "held") {
    const title = `${plural(held.length, "invariant")} held${everywhere}`;
    const fired = "Each one was first shown to fire on an injected violation.";
    return unexpected > 0
      ? opening("warn", "Needs a look", `${title}, but ${plural(unexpected, "transaction")} failed unexpectedly`, fired, failures)
      : opening("quiet", "No Breach", title, fired);
  }
  if (held.length > 0) {
    return opening(
      "warn",
      "Not fully judged",
      `${plural(held.length, "invariant")} held${everywhere}; ${open.length} more not fully judged`,
      "The table below says where and why.",
      failures
    );
  }
  return opening(
    "warn",
    "Not judged",
    table.axes.length > 0 ? "No invariant could be judged at every tested value" : "No invariant could be judged",
    `${
      recorded
        ? "No break was recorded, which does not show that any invariant held throughout."
        : "This Assessment does not record whether any invariant broke."
    } The table below says where and why.`,
    failures
  );
}

/** `broke at every tested value from 90 to 50`, or the values one by one when it did not break at one in between. */
function breakRange(row: BreachRow, table: BreachTable): string {
  const at = row.cells.flatMap((cell, index) => (cell.state === "broke" ? [index] : []));
  if (table.axes.length === 0) return "broke";
  if (table.axes.length > 1) return `broke at ${at.length} of ${table.values.length} tested values`;
  const first = at[0]!;
  const last = at[at.length - 1]!;
  const label = (index: number) => table.values[index]!.label;
  if (at.length === 1) return `broke at ${label(first)}`;
  return last - first + 1 === at.length
    ? `broke at every tested value from ${label(first)} to ${label(last)}`
    : `broke at ${at.map(label).join(", ")}`;
}

/** What the values without a named Breach showed. "Nothing broke" is said only of a value where every invariant held. */
function elsewhere(table: BreachTable): string {
  const unjudged = table.values.filter((value) => value.verdict === "not-judged");
  if (table.axes.length !== 1) {
    return table.axes.length > 1 && unjudged.length > 0
      ? `Not every invariant was judged at ${unjudged.length} of ${table.values.length} tested values.`
      : "";
  }
  const labels = (values: BreachTable["values"]) => values.map((value) => value.label);
  const unnamed = table.values.filter((value, index) => value.broke && table.rows.every((row) => row.cells[index]!.state !== "broke"));
  const quiet = table.values.filter((value) => value.verdict === "held");
  return [
    ...(unnamed.length > 0
      ? [`Something also broke at ${allOf(labels(unnamed))}; this Assessment does not record which invariant.`]
      : []),
    ...(unjudged.length > 0 ? [`Not every invariant was judged at ${anyOf(labels(unjudged))}.`] : []),
    ...(quiet.length > 0 ? [`Nothing broke at ${anyOf(labels(quiet))}.`] : []),
    ...(table.values.every((value) => value.broke) ? ["Something broke at every tested value."] : [])
  ].join(" ");
}

function firstReplay(model: AssessmentModel, context: AssessmentContext | null, table: BreachTable, row: BreachRow): Markup[] {
  const index = row.cells.findIndex((cell) => cell.state === "broke");
  const command = replayAt(model, context, table, row, index);
  if (command === null) return [];
  const where = table.axes.length > 0 ? ` at ${table.axes.length === 1 ? `${table.axes[0]} ` : ""}${table.values[index]!.label}` : "";
  return [
    html`<section class="first" aria-labelledby="replay">
<h2 id="replay">Replay the first one</h2>
<p>${code(row.invariant)}${where}. Run this in the folder that holds ${code(".riptide/")}:</p>
${commandBlock(command, `replay ${row.invariant}${where}`)}
</section>`
  ];
}

/** The replay command for one cell that broke, or null when no seed is recorded for it. */
function replayAt(
  model: AssessmentModel,
  context: AssessmentContext | null,
  table: BreachTable,
  row: BreachRow,
  index: number
): string | null {
  const cell = row.cells[index]!;
  if (cell.state !== "broke" || cell.seed === null) return null;
  const coordinate = table.values[index]!.coordinate ?? {};
  // Prefer the Breach the Assessment explains, so its Causal Trace matches the replay.
  const breach = context?.breaches.find(
    (entry) =>
      entry.invariant_id === row.invariant &&
      table.axes.every((axis) => entry.coordinate?.[axis] === coordinate[axis])
  );
  return (
    breach?.replay_command ??
    breachReplayCommand(context?.engine_version ?? cliPackageVersion(), cell.seed, coordinate, model.reproduction.flows_per_iteration)
  );
}

function runsFact(model: AssessmentModel, table: BreachTable): string {
  const total = table.values.reduce((sum, value) => sum + value.runs, 0);
  const missing = table.missing_runs;
  const absent = missing !== null && missing > 0 ? `; ${missing} more planned and missing` : "";
  if (table.values.some((value) => value.unfinished_runs === null)) {
    return `${total} of ${model.totals?.requested_runs ?? "an unknown number"} finished`;
  }
  const stopped = table.values.reduce((sum, value) => sum + value.unfinished_runs!, 0);
  return `${total}${stopped > 0 ? `, of which ${stopped} did not finish` : ""}${absent}`;
}

function ratio(exercise: { exercised: string[]; not_exercised: string[] }): string {
  return `${exercise.exercised.length} of ${exercise.exercised.length + exercise.not_exercised.length}`;
}

// ---------------------------------------------------------------------------
// Results per tested value
// ---------------------------------------------------------------------------

function resultsSection(model: AssessmentModel, table: BreachTable, context: AssessmentContext | null): Markup[] {
  if (table.rows.length === 0 && model.surface === null) return [];
  const named = table.rows.length > 0 && !(context === null && !table.named);
  const heatmap = model.surface && (!named || table.axes.length > 1 || !table.named) ? renderHeatmapHtml(model.surface) : null;
  return [
    html`<h2>Result at each tested value</h2>`,
    ...(named
      ? table.axes.length > 1
        ? [valueList(table)]
        : [
            ...(table.axes.length === 1
              ? [html`<p class="note">Values of ${code(table.axes[0]!)}, in the order the sweep lists them.</p>`]
              : []),
            ...valueMap(table)
          ]
      : []),
    ...(heatmap ? [heatmap] : []),
    ...replayList(model, context, table)
  ];
}

/** Invariants down, tested values across. The roles keep it a table where the phone layout stacks it. */
export function valueMapTable(
  table: Pick<BreachTable, "values" | "axes">,
  rows: Array<{ invariant: string; cells: Array<{ cls: string; mark: string; detail: string }> }>,
  caption: string
): Markup {
  const body = rows.map(
    (row) =>
      html`<tr role="row"><th scope="row" role="rowheader">${code(row.invariant)}</th>${row.cells.map(
        (cell, index) =>
          html`<td role="cell" class="${cell.cls}"><span class="v">${table.values[index]!.label}</span><b>${cell.mark}</b>${cell.detail}</td>`
      )}</tr>`
  );
  return html`<div class="scroll" tabindex="0" role="region" aria-label="${caption}"><table class="map" role="table"><caption>${caption}</caption><thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">Invariant</th>${table.values.map(
    (value) => html`<th scope="col" role="columnheader">${value.label}</th>`
  )}</tr></thead><tbody role="rowgroup">
${joined(body)}
</tbody></table></div>`;
}

function valueMap(table: BreachTable): Markup[] {
  const rows = table.rows.map((row) => ({
    invariant: row.invariant,
    cells: row.cells.map((cell, index) => mapCell(cell, table.values[index]!.runs))
  }));
  const reasons = table.rows.flatMap((row) => {
    const why = new Map<string, string[]>();
    row.cells.forEach((cell, index) => {
      if (cell.state === "not-judged") why.set(cell.why, [...(why.get(cell.why) ?? []), table.values[index]!.label]);
    });
    return [...why].map(([reason, labels]) => {
      const at = labels.length === table.values.length ? "" : ` at ${labels.join(", ")}`;
      return html`<li>${code(row.invariant)} was not judged${at}: ${reason}.</li>`;
    });
  });
  return [
    valueMapTable(table, rows, "Each invariant at each tested value, and in how many runs"),
    ...(reasons.length > 0 ? [html`<ul class="note">${reasons}</ul>`] : [])
  ];
}

function mapCell(cell: Cell, runs: number): { cls: string; mark: string; detail: string } {
  switch (cell.state) {
    case "broke":
      return { cls: "c-broke", mark: "Broke", detail: cell.runs === null ? "" : `${cell.runs} of ${runs}` };
    case "held":
      return { cls: "c-held", mark: "Held", detail: `${runs} of ${runs}` };
    case "not-judged":
      return { cls: "c-none", mark: "Not judged", detail: "" };
  }
}

/** With several axes a grid per invariant would not fit; list what each combination showed instead. */
function valueList(table: BreachTable): Markup {
  const rows = table.values.map((value, index) => {
    const broke = table.rows.flatMap((row) => {
      const cell = row.cells[index]!;
      return cell.state === "broke" ? [html`${code(row.invariant)} broke${cell.runs === null ? "" : ` in ${cell.runs}`}`] : [];
    });
    const open = table.rows.filter((row) => row.cells[index]!.state === "not-judged").map((row) => code(row.invariant));
    const cell = [
      ...(value.broke && broke.length === 0 ? [html`Something broke; which invariant is not recorded`] : broke),
      ...(open.length > 0 ? [html`Not judged: ${joined(open, ", ")}`] : []),
      ...(value.verdict === "held" ? [html`Every invariant held`] : [])
    ];
    return html`<tr><th scope="row">${value.label}</th><td>${value.runs}</td><td>${joined(cell, "<br>")}</td></tr>`;
  });
  return html`<div class="scroll" tabindex="0" role="region" aria-label="Result at each tested combination"><table><caption>Result at each tested combination</caption><thead><tr><th scope="col">Tested values</th><th scope="col">Runs</th><th scope="col">Result</th></tr></thead><tbody>
${joined(rows)}
</tbody></table></div>`;
}

function replayList(model: AssessmentModel, context: AssessmentContext | null, table: BreachTable): Markup[] {
  if (table.axes.length === 0) return [];
  const items = table.values.flatMap((value, index) => {
    const commands = new Map<string, string[]>();
    for (const row of table.rows) {
      const command = replayAt(model, context, table, row, index);
      if (command !== null) commands.set(command, [...(commands.get(command) ?? []), row.invariant]);
    }
    return [...commands].map(
      ([command, invariants]) =>
        html`<h4>${value.label}: ${joined(invariants.map(code), ", ")}</h4>${commandBlock(command, `replay ${value.label}, ${invariants.join(", ")}`)}`
    );
  });
  if (items.length < 2) return [];
  return [
    html`<details><summary>Replay any value that broke (${plural(items.length, "command")})</summary><div class="in">${joined(items)}</div></details>`
  ];
}

// ---------------------------------------------------------------------------
// Assessment Context: Breaches, Gaps, invariants, Scope Declaration
// ---------------------------------------------------------------------------

function breachesSection(model: AssessmentModel, context: AssessmentContext | null): Markup[] {
  if (context === null || context.breaches.length === 0) return [];
  return [
    html`<h2>${context.breaches.length === 1 ? "The Breach" : "Breaches"}, step by step</h2>`,
    ...context.breaches.map((breach) => {
      const at = Object.entries(breach.coordinate ?? {})
        .map(([axis, value]) => `${axis} ${value}`)
        .join(", ");
      const where = at ? ` at ${at}` : "";
      return joined([
        html`<article class="item">`,
        html`<h3>${code(breach.invariant_id)}${where}</h3>`,
        ...(breach.replay_command ? [commandBlock(breach.replay_command, `replay ${breach.invariant_id}${where}`)] : []),
        ...anyPriceBeside(model, breach),
        // Headings inside the trace sit below this Breach's own.
        trusted(markdownToHtml(breach.causal_trace ?? "", 3)),
        html`</article>`
      ]);
    })
  ];
}

/** A Breach whose runs also landed a call no real caller may accept. */
function anyPriceBeside(model: AssessmentModel, breach: AssessmentContext["breaches"][number]): Markup[] {
  const found = model.scope.any_price?.breaks.find(
    (entry) => entry.invariant === breach.invariant_id && sameCoordinate(entry.coordinate, breach.coordinate ?? {})
  );
  if (found === undefined) return [];
  const { broke, seeds, sent, unclear, unclear_seeds } = found;
  const names = (values: string[]) => joined(values.map(code), ", ");
  const among = (runs: string[]) => (runs.includes(breach.seed) ? ", the one this command replays among them," : "");
  const replayed = unclear_seeds.includes(breach.seed) ? "" : among(seeds) || ", but not the one this command replays,";
  const sure = html`${seeds.length} of the ${plural(broke, "run")} that broke it here${replayed} also sent ${names(sent)} at any price.`;
  const maybe = html`${unclear_seeds.length} of the ${plural(broke, "run")} that broke it here${among(unclear_seeds)} may also have sent ${names(unclear)} at any price.`;
  return [
    html`<p class="note">${joined([...(seeds.length > 0 ? [sure] : []), ...(unclear_seeds.length > 0 ? [maybe] : [])], " ")} This does not show that the Breach needs that call.</p>`
  ];
}

/** The calls the run landed whose price limit the adapter sends as 0. */
function anyPriceNote(model: AssessmentModel): Markup {
  const landed = model.scope.any_price;
  if (landed === undefined) return html`<p>Whether a call was sent at any price is not recorded.</p>`;
  const names = (values: string[]) => joined(values.map(code), ", ");
  const zero = (args: string[]) => html`${names(args)} 0`;
  const sentences = [
    ...(landed.calls.length > 0
      ? [html`Sent at any price: ${joined(landed.calls.map((call) => html`${code(call.instruction)} by ${names(call.personas)} (${zero(call.args)})`), ", ")}. A caller who sets a limit may have that call refused.`]
      : []),
    ...(landed.unclear.length > 0
      ? [html`May have been sent at any price: ${joined(landed.unclear.map((call) => html`${code(call.instruction)} (${zero(call.args)} when sent by ${names(call.personas)})`), ", ")}; the run does not record who sent it.`]
      : []),
    ...(landed.calls.length + landed.unclear.length === 0
      ? [html`No call that landed had a limit the Engine knows by name (${code("min_…_out")} and the like) set to 0.`]
      : []),
    html`A limit under another name, or one set in ${code("flows.rs")}, is not checked.`
  ];
  return html`<p>${joined(sentences, " ")}</p>`;
}

export function gapList(gaps: AssessmentContext["gaps"]): Markup {
  return html`<ul class="gaps">${gaps.map(
    (gap) =>
      html`<li><strong>${gap.subject}</strong><p>${prose(gap.reason)}</p><p class="note">To test it: ${prose(gap.unblock)}</p></li>`
  )}</ul>`;
}

function gapsSection(model: AssessmentModel, context: AssessmentContext | null): Markup[] {
  const title = html`<h2 id="gaps">What was not tested</h2>`;
  if (context !== null) {
    return context.gaps.length > 0
      ? [title, html`<p>Nothing in this Assessment says whether these are safe.</p>`, gapList(context.gaps)]
      : [title, html`<p>No Gap is recorded. Values and seeds outside the ones above were still not tested.</p>`];
  }
  const limits = [
    ...model.coverage_statement.blocked.map((row) => `${row.flow} (${row.status}): ${row.notes}`),
    ...model.risk_plan.known_coverage_limits
  ];
  return [
    title,
    html`<p>This page was rendered from Engine Output alone. The Gaps, Firing Checks and Causal Traces come with the delivered Assessment.</p>`,
    ...(limits.length > 0 ? [html`<ul>${limits.map((limit) => html`<li>${prose(limit)}</li>`)}</ul>`] : [])
  ];
}

const FIRING_CHECK_WORDS = { fired: "fired", "did-not-fire": "did not fire", "not-run": "not run" } as const;

function invariantsSection(context: AssessmentContext | null, table: BreachTable): Markup[] {
  if (context === null || context.invariants.length === 0) return [];
  const judged = new Map(table.rows.map((row) => [row.invariant, row]));
  const rows = context.invariants.map(
    (invariant) =>
      html`<tr><th scope="row">${code(invariant.id)}</th><td>${
        invariant.provenance === "floor" ? `Floor Invariant (${context.family})` : "written for this program"
      }</td><td>${FIRING_CHECK_WORDS[invariant.firing_check]}</td><td>${outcomeWords(invariant.outcome, judged.get(invariant.id)!, table)}</td></tr>`
  );
  return [
    html`<h2>Invariants</h2>`,
    html`<p>A Firing Check injects a violation to prove the invariant can catch one. Without it, silence counts for nothing.</p>`,
    html`<div class="scroll" tabindex="0" role="region" aria-label="Invariants"><table><thead><tr><th scope="col">Invariant</th><th scope="col">Where it comes from</th><th scope="col">Firing Check</th><th scope="col">Outcome</th></tr></thead><tbody>
${joined(rows)}
</tbody></table></div>`
  ];
}

/** The outcome the Assessment reports, unless it says held and the run does not show that at every value. */
function outcomeWords(outcome: AssessmentContext["invariants"][number]["outcome"], row: BreachRow, table: BreachTable): string {
  if (outcome !== "held" || row.verdict === "held") return outcome === "gap" ? "Gap" : outcome;
  const open = table.values.filter((_, index) => row.cells[index]!.state !== "held");
  if (open.length === table.values.length) return "not judged";
  return `not judged at ${open.length > 4 ? `${open.length} tested values` : anyOf(open.map((value) => value.label))}`;
}

export function assumptionList(assumptions: AssessmentContext["scope_declaration"]): Markup {
  return html`<ul class="gaps">${assumptions.map(
    (entry) =>
      html`<li>${prose(entry.assumption)}<p class="note">Why: ${prose(entry.reason)}</p><p class="note">To change it: ${code(entry.override)}</p></li>`
  )}</ul>`;
}

function scopeSection(model: AssessmentModel, context: AssessmentContext | null): Markup[] {
  if (context === null) return [];
  const names = (values: string[]) => (values.length > 0 ? joined(values.map(code), ", ") : "none");
  const { instructions, actors } = context.coverage;
  return [
    html`<h2>What was assumed and exercised</h2>`,
    html`<p>Instructions exercised: ${names(instructions.exercised)}. Not exercised: ${names(instructions.not_exercised)}.</p>`,
    html`<p>Actors exercised: ${names(actors.exercised)}. Not exercised: ${names(actors.not_exercised)}.</p>`,
    anyPriceNote(model),
    ...(context.scope_declaration.length > 0
      ? [
          html`<details><summary>${plural(context.scope_declaration.length, "assumption")} made in place of asking (Depth: ${context.depth})</summary><div class="in">${assumptionList(context.scope_declaration)}</div></details>`
        ]
      : [])
  ];
}

function rerunSection(model: AssessmentModel): Markup[] {
  const { commands } = model.reproduction;
  if (commands.length === 0) return [];
  return [
    html`<h2>Rerun the whole Assessment</h2>`,
    html`<p>In order, in the folder that holds ${code(".riptide/")}:</p>`,
    ...commands.map((command, index) => commandBlock(command, `rerun step ${index + 1} of ${commands.length}`))
  ];
}

function engineOutputSection(markdown: string, model: AssessmentModel, open: boolean): Markup {
  let body = markdownToHtml(markdown, 1).replace(/<h2 class="rt-h1">[\s\S]*?<\/h2>\n?/, "");
  const heatmap = model.surface ? renderHeatmapHtml(model.surface) : null;
  if (heatmap) body = replaceFailureHeatmapSection(body, heatmap.toString());
  return html`<h2>Full Engine Output</h2>
<p class="note">Assessment digest ${code(model.assessment_digest)}</p>
<details${trusted(open ? " open" : "")}><summary>Everything the Engine recorded</summary><div class="in engine">
${trusted(body)}
</div></details>`;
}

// ---------------------------------------------------------------------------
// Cover page for the PDF
// ---------------------------------------------------------------------------

function coverPage(model: AssessmentModel): Markup {
  const meta: Array<[string, string]> = [
    ["Protocol", model.protocol.name],
    ["Verdict", VERDICT_WORDS[model.verdict.value]],
    ...(model.protocol.assessment_date?.trim() ? ([["Date", model.protocol.assessment_date]] as Array<[string, string]>) : []),
    ["Commit", model.protocol.commit?.trim() || "not declared"]
  ];
  const art = readBrandAsset("cover-art.png").toString("base64");
  return html`<section class="rt-cover">
<div class="rt-cover-art" aria-hidden="true"><img class="rt-cover-art-img" src="data:image/png;base64,${art}" alt=""></div>
<div class="rt-cover-inner">
<div class="rt-brand">${RIPTIDE_LOGO}</div>
<div class="rt-cover-mid"><p class="rt-cover-title">${model.protocol.name} Assessment</p>
<p class="rt-cover-boundary">Simulation evidence over a declared, fixed-seed region. It is not audit signoff, formal verification or a mainnet prediction.</p></div>
<dl class="rt-cover-meta">${meta.map(([label, value]) => html`<div class="rt-cover-cell"><dt>${label}</dt><dd>${value}</dd></div>`)}</dl>
</div>
</section>`;
}

/** Swap the markdown glyph heatmap for the drawn one; the headings are one level down, inside the Engine Output. */
function replaceFailureHeatmapSection(body: string, heatmap: string): string {
  const marker = '<h4 class="rt-h3">Failure-rate heatmap</h4>';
  const start = body.indexOf(marker);
  if (start < 0) return body;
  const contentStart = start + marker.length;
  const next = body.slice(contentStart).search(/<h[34] class="rt-h[23]">/);
  const end = next < 0 ? body.length : contentStart + next;
  return `${body.slice(0, contentStart)}\n${heatmap}\n${body.slice(end)}`;
}

// ---------------------------------------------------------------------------
// Visual failure-rate heatmap (R5.2) — built from the model's surface
// ---------------------------------------------------------------------------

interface PooledRate {
  runs: number;
  rate: number | null;
}

/** Render the visual heatmap, or null when the surface has no placeable runs. */
function renderHeatmapHtml(surface: RiskSurfaceDocument): Markup | null {
  const ranked = surface.sensitivity.ranking;
  if (surface.axes.length === 0 || ranked.length === 0) return null;
  if (!surface.cells.some((cell) => cell.run_count > 0)) return null;

  const rowAxis = axisByName(surface, ranked[0]!.axis);
  if (!rowAxis) return null;
  const colAxis = ranked.length >= 2 ? axisByName(surface, ranked[1]!.axis) ?? null : null;

  return colAxis ? render2dHeatmap(surface, rowAxis, colAxis) : render1dHeatmap(surface, rowAxis);
}

function render2dHeatmap(surface: RiskSurfaceDocument, rowAxis: RiskSurfaceAxis, colAxis: RiskSurfaceAxis): Markup {
  const rows = rowAxis.bins.map(
    (rowBin) =>
      html`<tr><th class="rt-hm-axis" scope="row">${rowBin.label}</th>${colAxis.bins.map((colBin) =>
        heatmapCell(
          poolCells(surface.cells, [
            [rowAxis.name, rowBin.index],
            [colAxis.name, colBin.index]
          ])
        )
      )}</tr>`
  );
  return html`<figure class="rt-heatmap">
<figcaption class="rt-label">Rows: ${rowAxis.name} (rank 1) · Columns: ${colAxis.name} (rank 2)</figcaption>
<table class="rt-hm-grid">
<thead><tr><th class="rt-hm-corner" scope="col">${rowAxis.name} ↓ / ${colAxis.name} →</th>${colAxis.bins.map(
    (bin) => html`<th class="rt-hm-axis" scope="col">${bin.label}</th>`
  )}</tr></thead>
<tbody>
${joined(rows)}
</tbody>
</table>
${HEATMAP_LEGEND}
</figure>`;
}

function render1dHeatmap(surface: RiskSurfaceDocument, rowAxis: RiskSurfaceAxis): Markup {
  const rows = rowAxis.bins.map((bin) => {
    const pooled = poolCells(surface.cells, [[rowAxis.name, bin.index]]);
    return html`<tr><th class="rt-hm-axis" scope="row">${bin.label}</th>${heatmapCell(pooled)}<td class="rt-hm-n-col">${pooled.runs}</td></tr>`;
  });
  return html`<figure class="rt-heatmap">
<figcaption class="rt-label">Axis: ${rowAxis.name} (most sensitive)</figcaption>
<table class="rt-hm-grid">
<thead><tr><th class="rt-hm-corner" scope="col">${rowAxis.name}</th><th class="rt-hm-axis" scope="col">Failure rate</th><th class="rt-hm-axis" scope="col">Runs</th></tr></thead>
<tbody>
${joined(rows)}
</tbody>
</table>
${HEATMAP_LEGEND}
</figure>`;
}

function heatmapCell(pooled: PooledRate): Markup {
  if (pooled.rate === null) return html`<td class="rt-hm-cell rt-hm-empty">—</td>`;
  return html`<td class="rt-hm-cell ${shadeBucket(pooled.rate).cls}"><span class="rt-hm-rate">${formatPercent(pooled.rate)}</span><span class="rt-hm-n">n=${pooled.runs}</span></td>`;
}

const HEATMAP_LEGEND = html`<div class="rt-hm-legend"><span class="rt-hm-key rt-hm-b0">0–25%</span><span class="rt-hm-key rt-hm-b1">25–50%</span><span class="rt-hm-key rt-hm-b2">50–75%</span><span class="rt-hm-key rt-hm-b3">75–100%</span><span class="rt-hm-key rt-hm-empty">no runs</span></div>`;

function shadeBucket(rate: number): { cls: string } {
  if (rate < 0.25) return { cls: "rt-hm-b0" };
  if (rate < 0.5) return { cls: "rt-hm-b1" };
  if (rate < 0.75) return { cls: "rt-hm-b2" };
  return { cls: "rt-hm-b3" };
}

/**
 * Pool every cell whose coordinates match all `constraints` (axis → bin index),
 * recovering failed counts as `round(rate × run_count)`. Mirrors the
 * surface-narrative pooling so the visual heatmap agrees with the markdown one.
 */
function poolCells(cells: RiskSurfaceCell[], constraints: Array<[string, number]>): PooledRate {
  let runs = 0;
  let failed = 0;
  for (const cell of cells) {
    const match = constraints.every(([axis, binIndex]) =>
      cell.coords.some((coord) => coord.axis === axis && coord.bin_index === binIndex)
    );
    if (!match) continue;
    runs += cell.run_count;
    failed += Math.round(cell.invariant_failure_rate * cell.run_count);
  }
  return { runs, rate: runs === 0 ? null : failed / runs };
}

function axisByName(surface: RiskSurfaceDocument, name: string): RiskSurfaceAxis | undefined {
  return surface.axes.find((axis) => axis.name === name);
}

function formatPercent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

// ---------------------------------------------------------------------------
// Minimal, deterministic markdown → HTML for the assessment template subset
// ---------------------------------------------------------------------------

/**
 * A focused converter for the constrained markdown `render-markdown.ts` emits:
 * ATX headings, paragraphs, `-`/`- [ ]` bullet lists, fenced code blocks,
 * GFM pipe tables, plus inline bold (`**`) and code (`` ` ``). It is not a
 * general markdown engine; it covers exactly what the assessment template
 * produces so the presentation export stays dependency-free and deterministic.
 * `under` is how many heading levels the result sits below, so a `#` inside a
 * Causal Trace never outranks the page's own headings.
 */
export function markdownToHtml(markdown: string, under = 0): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;

    if (line.trim().length === 0) {
      index += 1;
      continue;
    }

    // Fenced code block.
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/.test(lines[index]!)) {
        code.push(lines[index]!);
        index += 1;
      }
      index += 1; // closing fence
      out.push(`<pre class="rt-code" tabindex="0"><code>${code.map(escapeHtml).join("\n")}</code></pre>`);
      continue;
    }

    // ATX heading.
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = heading[1]!.length;
      out.push(renderHeading(level, heading[2]!, under));
      index += 1;
      continue;
    }

    // Pipe table: a `|`-row immediately followed by a separator row.
    if (line.trimStart().startsWith("|") && index + 1 < lines.length && isTableSeparator(lines[index + 1]!)) {
      const table: string[] = [line];
      index += 2; // header + separator
      while (index < lines.length && lines[index]!.trimStart().startsWith("|")) {
        table.push(lines[index]!);
        index += 1;
      }
      out.push(renderTable(table));
      continue;
    }

    // Bullet list (including `- [ ]` checklist items).
    if (/^\s*-\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\s*-\s+/.test(lines[index]!)) {
        items.push(renderListItem(lines[index]!));
        index += 1;
      }
      out.push(`<ul class="rt-list">\n${items.join("\n")}\n</ul>`);
      continue;
    }

    // Paragraph: gather consecutive plain lines.
    const para: string[] = [];
    while (
      index < lines.length &&
      lines[index]!.trim().length > 0 &&
      !/^(#{1,6})\s+/.test(lines[index]!) &&
      !/^```/.test(lines[index]!) &&
      !/^\s*-\s+/.test(lines[index]!) &&
      !(lines[index]!.trimStart().startsWith("|") && index + 1 < lines.length && isTableSeparator(lines[index + 1]!))
    ) {
      para.push(lines[index]!);
      index += 1;
    }
    out.push(`<p class="rt-body">${inline(para.join(" "))}</p>`);
  }

  return out.join("\n");
}

function renderHeading(level: number, text: string, under: number): string {
  const cls = level === 1 ? "rt-h1" : level === 2 ? "rt-h2" : level === 3 ? "rt-h3" : "rt-subhead";
  const tag = `h${Math.min(level + under, 6)}`;
  return `<${tag} class="${cls}">${inline(text)}</${tag}>`;
}

function renderListItem(line: string): string {
  const content = line.replace(/^\s*-\s+/, "");
  const checkbox = content.match(/^\[( |x|X)\]\s+(.*)$/);
  if (checkbox) {
    const checked = checkbox[1]!.toLowerCase() === "x";
    return `<li class="rt-check"><span class="rt-box">${checked ? "☑" : "☐"}</span> ${inline(checkbox[2]!)}</li>`;
  }
  return `<li>${inline(content)}</li>`;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  return /^\|?[\s:|-]+\|[\s:|-]*$/.test(trimmed) && trimmed.includes("-");
}

function renderTable(rows: string[]): string {
  const header = splitRow(rows[0]!);
  const bodyRows = rows.slice(1);
  const head = `<tr>${header.map((cellText) => `<th scope="col">${inline(cellText)}</th>`).join("")}</tr>`;
  const body = bodyRows
    .map((row) => {
      const cells = splitRow(row);
      return `<tr>${cells.map((cellText) => `<td>${inline(cellText)}</td>`).join("")}</tr>`;
    })
    .join("\n");
  return `<div class="scroll"><table class="rt-table">\n<thead>${head}</thead>\n<tbody>\n${body}\n</tbody>\n</table></div>`;
}

/** Split a pipe-table row into trimmed cells, honoring the renderer's `\|` escape. */
function splitRow(row: string): string[] {
  let trimmed = row.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed
    .split(/(?<!\\)\|/)
    .map((cellText) => cellText.replace(/\\\|/g, "|").trim());
}

// ---------------------------------------------------------------------------
// Inline formatting + escaping
// ---------------------------------------------------------------------------

/** Program-supplied prose, with its backticks and bold drawn. */
function prose(text: string): Markup {
  return trusted(inline(text));
}

function inline(text: string): string {
  let html = escapeHtml(text);
  // Inline code first so `**` inside a code span is not treated as bold.
  html = html.replace(/`([^`]+)`/g, (_match, code: string) => `<code class="rt-ic">${inlineCode(code)}</code>`);
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  return html;
}

function inlineCode(escapedCode: string): string {
  return escapedCode
    .split(/(\s+)/)
    .map((part) => {
      if (/^\s+$/.test(part)) return part;
      return inlineCodeToken(part);
    })
    .join("");
}

function inlineCodeToken(token: string): string {
  if (/^--[A-Za-z0-9][A-Za-z0-9_-]*(=.*)?$/.test(token)) {
    return `<span class="rt-ic-flag">${token}</span>`;
  }
  return token.replace(/\//g, "/<wbr>").replace(/(?<=[A-Za-z0-9])-(?=[A-Za-z0-9])/g, "-<wbr>");
}

// ---------------------------------------------------------------------------
// Styles this page adds to the shared ones
// ---------------------------------------------------------------------------

const ENGINE_STYLES = `
.engine{font-size:15px;}
.engine h3{font-size:19px;margin-top:36px;}
.engine h4{font-size:16px;margin-top:24px;}
.engine table.rt-table{min-width:640px;font-size:13px;}
.engine li.rt-check{list-style:none;margin-left:-22px;}
figure.rt-heatmap{margin:0 0 18px;overflow-x:auto;}
.rt-heatmap figcaption{color:var(--dim);font-size:14px;margin:0 0 8px;}
table.rt-hm-grid{border-collapse:separate;border-spacing:3px;width:auto;min-width:min(100%,420px);}
table.rt-hm-grid th,table.rt-hm-grid td{border:0;}
.rt-hm-corner{color:var(--dim);font-weight:500;}
.rt-hm-axis{font-family:var(--mono);font-size:13px;white-space:nowrap;}
.rt-hm-cell{border-radius:5px;text-align:center;min-width:68px;line-height:1.3;}
.rt-hm-rate{display:block;font-weight:650;}
.rt-hm-n{display:block;font-size:12px;}
.rt-hm-b0{color:var(--ok);background:var(--ok-bg);}
.rt-hm-b1{color:var(--ink);background:color-mix(in srgb,var(--bad-bg) 45%,var(--bg));}
.rt-hm-b2{color:var(--bad);background:var(--bad-bg);}
.rt-hm-b3{color:var(--bad);background:var(--bad-bg);box-shadow:inset 0 0 0 1px var(--bad-line);}
.rt-hm-empty{color:var(--dim);}
.rt-hm-legend{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;}
.rt-hm-key{font-size:12px;padding:3px 8px;border-radius:4px;}
`;

/* The cover fills its own sheet, and Chromium paints the @page background into
   the margins, so the PDF is dark to every edge. */
const COVER_STYLES = `
.rt-cover{position:relative;overflow:hidden;display:flex;min-height:980px;padding:46px 44px;background:#0B141C;}
.rt-cover-art{position:absolute;inset:0;}
.rt-cover-art-img{display:block;width:100%;height:100%;object-fit:cover;}
.rt-cover-art::after{content:"";position:absolute;inset:0;
  background:linear-gradient(176deg,rgba(7,11,17,0.84) 0%,rgba(7,11,17,0.4) 40%,rgba(7,11,17,0.9) 100%);}
.rt-cover-inner{position:relative;display:flex;flex-direction:column;flex:1;}
.rt-brand .rt-logo{display:block;height:42px;width:auto;}
.rt-cover-mid{flex:1;display:flex;flex-direction:column;justify-content:center;}
p.rt-cover-title{font-size:52px;line-height:1.05;font-weight:650;color:var(--ink);margin:0 0 22px;max-width:12em;}
p.rt-cover-boundary{max-width:30em;}
dl.rt-cover-meta{display:flex;flex-wrap:wrap;gap:14px 36px;margin:0;}
dl.rt-cover-meta dt{font-size:14px;color:var(--dim);}
dl.rt-cover-meta dd{margin:0;font-weight:600;color:var(--ink);}
@page{size:letter;margin:16mm 14mm 18mm;background:#070B11;}
@page rt-cover-page{margin:0;background:#070B11;}
@media print{
  body{-webkit-print-color-adjust:exact;print-color-adjust:exact;}
  .rt-cover{page:rt-cover-page;min-height:277mm;padding:30mm 26mm;break-after:page;}
  .top{display:none;}
  main,.top{max-width:none;padding:0;}
}
`;
