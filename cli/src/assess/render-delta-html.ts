// The Breach comparison as a page: which invariant now breaks, stopped
// breaking or still breaks at each tested value, then what else moved.

import type { BreachComparison, BreachTable } from "./breach-table.js";
import { breachReplayCommand } from "./context.js";
import { lacksValueRecord, type Delta, type LoadedAssessment } from "./delta.js";
import { code, commandBlock, html, joined, plural, renderPage, type Markup } from "./html-page.js";
import { valueMapTable } from "./render-html.js";
import type { ChangeKind } from "./verdict.js";

export interface DeltaPageInput {
  previous: LoadedAssessment;
  current: LoadedAssessment;
  /** The current Assessment's table: its values are both Assessments' values. */
  table: BreachTable;
  comparison: BreachComparison;
  delta: Delta;
  programChanged: boolean | null;
  simulationChanged: boolean | null;
}

interface KindWords {
  cls: string;
  mark: string;
  detail: string;
  /** The heading over its changes. */
  title: string;
  /** How the count reads: `2 added`. */
  counted: string;
}

const KINDS: Record<ChangeKind, KindWords> = {
  added: { cls: "c-broke", mark: "Added", detail: "", title: "Added", counted: "added" },
  broke_not_judged_before: {
    cls: "c-broke",
    mark: "Breaks",
    detail: "not judged before",
    title: "Breaks now, not judged before",
    counted: "breaking now and not judged before"
  },
  no_longer_judged: { cls: "c-none", mark: "Not judged", detail: "", title: "No longer judged", counted: "no longer judged" },
  never_judged: { cls: "c-none", mark: "Not judged", detail: "", title: "Not judged in either", counted: "not judged in either" },
  same_gap: { cls: "c-none", mark: "Gap", detail: "in both", title: "Left open by the same Gap in both", counted: "left open by the same Gap in both" },
  fixed: { cls: "c-fixed", mark: "Fixed", detail: "", title: "Fixed", counted: "fixed" },
  unchanged: { cls: "c-held", mark: "Still breaks", detail: "", title: "Still breaking", counted: "still breaking" },
  held_not_judged_before: {
    cls: "c-held",
    mark: "Held",
    detail: "not judged before",
    title: "Held now, not judged before",
    counted: "held now and not judged before"
  }
};

export function renderDeltaHtml(input: DeltaPageInput): string {
  const { previous, current, table, comparison, delta } = input;
  const kinds = Object.keys(KINDS) as ChangeKind[];
  const counts = kinds.filter((kind) => comparison.summary[kind] > 0).map((kind) => `${comparison.summary[kind]} ${KINDS[kind].counted}`);
  const { tone, state, title } = headline(comparison);
  const invariants = [...new Set(comparison.changes.map((change) => change.invariant))];
  const oneAxis = table.axes.length <= 1;
  return renderPage({
    title: `${current.model.protocol.name}: ${previous.name} to ${current.name}`,
    body: [
      html`<p class="subject"><strong>${current.model.protocol.name}</strong>: Assessment ${previous.name} compared with ${current.name}</p>`,
      html`<p class="state ${tone}">${state}</p>`,
      html`<h1>${title}</h1>`,
      html`<p class="lede">${
        counts.length > 0
          ? `Counted once per invariant per tested value: ${counts.join(", ")}.`
          : comparison.verdict === "clear"
            ? "Every invariant held at every tested value in both."
            : "Neither Assessment names an invariant."
      }</p>`,
      html`<ul>${[
        changedLine(input.programChanged, "The program binary changed.", "The program binary is the same, byte for byte.", "Whether the program binary changed is not recorded."),
        changedLine(
          input.simulationChanged,
          "The simulation changed too, so a difference below may come from it and not from the program.",
          "The simulation is the same.",
          "Whether the simulation changed is not recorded."
        ),
        ...[previous, current]
          .filter(lacksValueRecord)
          .map(
            ({ name }) =>
              `Assessment ${name} does not record which invariant broke at each value. Rerun its own commands once with this Engine, into a new directory, and compare with that.`
          )
      ].map((line) => html`<li>${line}</li>`)}</ul>`,
      ...(comparison.changes.length > 0 && oneAxis
        ? [
            html`<h2>Change at each tested value</h2>`,
            ...(table.axes[0] ? [html`<p class="note">Values of ${code(table.axes[0])}, in the order the sweep lists them.</p>`] : []),
            valueMapTable(
              table,
              invariants.map((invariant) => ({
                invariant,
                cells: table.values.map((value) => {
                  const change = comparison.changes.find((entry) => entry.invariant === invariant && entry.value === value.label);
                  return change ? KINDS[change.change] : { cls: "c-blank", mark: "Held", detail: "in both" };
                })
              })),
              "What changed for each invariant at each tested value"
            )
          ]
        : []),
      ...kinds.flatMap((kind) => changeSection(input, kind)),
      ...gapLines(delta),
      ...metricMoves(delta),
      html`<p class="note">An invariant counts as held, and a Breach as fixed, only where a Firing Check fired and every run judged it. This is simulation evidence for these values and seeds, not audit signoff.</p>`
    ]
  });
}

function headline({ verdict, summary }: BreachComparison): { tone: string; state: string; title: string } {
  const open = summary.no_longer_judged + summary.never_judged;
  const alsoOpen = open > 0 ? `; ${plural(open, "result")} not judged` : "";
  switch (verdict) {
    case "added":
      return { tone: "bad", state: "New Breach", title: `${plural(summary.added, "Breach", "Breaches")} added${alsoOpen}` };
    case "broke-now":
      return {
        tone: "bad",
        state: "Breach",
        title: `${plural(summary.broke_not_judged_before, "Breach", "Breaches")} now, not judged before${alsoOpen}`
      };
    case "not-judged":
      return { tone: "warn", state: "Not judged", title: open > 0 ? `${plural(open, "result")} not judged` : "Nothing was judged" };
    case "clear": {
      const title =
        summary.fixed > 0
          ? `${plural(summary.fixed, "Breach", "Breaches")} fixed, none added`
          : summary.unchanged > 0
            ? "No Breach added or fixed"
            : summary.held_not_judged_before > 0
              ? "No Breach now"
              : "No Breach in either Assessment";
      const gap = summary.same_gap > 0 ? `; ${plural(summary.same_gap, "result")} left open by the same Gap in both` : "";
      return { tone: "quiet", state: "No new Breach", title: `${title}${gap}` };
    }
  }
}

function changedLine(changed: boolean | null, yes: string, no: string, unknown: string): string {
  return changed === null ? unknown : changed ? yes : no;
}

function changeSection({ current, table, comparison }: DeltaPageInput, kind: ChangeKind): Markup[] {
  const axis = table.axes.length === 1 ? `${table.axes[0]} ` : "";
  // One entry per result that reads the same, over every value it was found at.
  const groups = new Map<string, { invariant: string; values: string[]; previous: string; current: string; command: string | null }>();
  for (const change of comparison.changes.filter((entry) => entry.change === kind)) {
    const index = table.values.findIndex((value) => value.label === change.value);
    const cell = table.rows.find((row) => row.invariant === change.invariant)?.cells[index];
    const command =
      (kind === "added" || kind === "broke_not_judged_before") && cell?.state === "broke" && cell.seed !== null
        ? breachReplayCommand(
            current.context.engine_version,
            cell.seed,
            change.coordinate,
            current.model.reproduction.flows_per_iteration
          )
        : null;
    const key = JSON.stringify([change.invariant, change.previous, change.current, command]);
    const group = groups.get(key) ?? { ...change, values: [], command };
    group.values.push(change.value);
    groups.set(key, group);
  }
  if (groups.size === 0) return [];
  const items = [...groups.values()].map((group) => {
    const at = table.axes.length > 0 ? ` at ${axis}${group.values.join(table.axes.length > 1 ? "; " : ", ")}` : "";
    return html`<li><strong>${code(group.invariant)}${at}</strong><p>Before: ${group.previous}. Now: ${group.current}.</p>${
      group.command === null ? "" : commandBlock(group.command, `replay ${group.invariant}${at}`)
    }</li>`;
  });
  return [html`<h2>${KINDS[kind].title}</h2>`, html`<ul class="gaps">${joined(items)}</ul>`];
}

function gapLines(delta: Delta): Markup[] {
  const lines = [
    ...delta.gaps_opened.map((subject) => html`No longer tested: ${code(subject)}`),
    ...delta.gaps_closed.map((subject) => html`Now tested: ${code(subject)}`),
    ...delta.new_instructions.map((entry) => html`New instruction ${code(entry.instruction)}, ${entry.exercised ? "exercised" : "not exercised"}`)
  ];
  return lines.length > 0 ? [html`<h2>What is tested</h2>`, html`<ul>${lines.map((line) => html`<li>${line}</li>`)}</ul>`] : [];
}

function metricMoves(delta: Delta): Markup[] {
  if (delta.metric_moves.length === 0) return [html`<h2>Figures</h2>`, html`<p>No figure moved.</p>`];
  const show = (value: string | number | boolean | null) => (value === null ? "none" : String(value));
  const rows = delta.metric_moves.map(
    (move) => html`<tr><th scope="row">${code(move.metric)}</th><td>${show(move.previous)}</td><td>${show(move.current)}</td></tr>`
  );
  return [
    html`<h2>Figures</h2>`,
    html`<details><summary>${plural(delta.metric_moves.length, "figure")} moved</summary><div class="in"><div class="scroll" tabindex="0" role="region" aria-label="Figures that moved"><table><thead><tr><th scope="col">Figure</th><th scope="col">Before</th><th scope="col">Now</th></tr></thead><tbody>
${joined(rows)}
</tbody></table></div></div></details>`
  ];
}
