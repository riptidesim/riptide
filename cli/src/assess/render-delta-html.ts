// The Breach comparison as a page: which invariant now breaks, stopped
// breaking or still breaks at each tested value, then what else moved.

import type { BreachChangeKind, BreachComparison, BreachTable } from "./breach-table.js";
import { breachReplayCommand } from "./context.js";
import type { Delta, LoadedAssessment } from "./delta.js";
import { code, commandBlock, escapeHtml, plural, renderPage } from "./html-page.js";
import { valueMapTable } from "./render-html.js";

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

const CELL: Record<BreachChangeKind, { cls: string; mark: string }> = {
  added: { cls: "c-broke", mark: "Added" },
  fixed: { cls: "c-fixed", mark: "Fixed" },
  unchanged: { cls: "c-held", mark: "Still breaks" },
  not_judged: { cls: "c-none", mark: "Not judged" }
};

const SECTIONS: Array<[BreachChangeKind, string]> = [
  ["added", "Added"],
  ["not_judged", "Cannot tell"],
  ["fixed", "Fixed"],
  ["unchanged", "Still breaking"]
];

export function renderDeltaHtml(input: DeltaPageInput): string {
  const { previous, current, table, comparison, delta } = input;
  const { added, fixed, unchanged, not_judged } = comparison.summary;
  const state = added > 0 ? "bad" : not_judged > 0 ? "warn" : "quiet";
  const headline =
    added > 0
      ? `${plural(added, "Breach", "Breaches")} added`
      : not_judged > 0
        ? `No Breach added, but ${plural(not_judged, "result")} cannot be compared`
        : fixed > 0
          ? `${plural(fixed, "Breach", "Breaches")} fixed, none added`
          : "No Breach added or fixed";
  const invariants = [...new Set(comparison.changes.map((change) => change.invariant))];
  const oneAxis = table.axes.length <= 1;
  return renderPage({
    title: `${current.model.protocol.name}: ${previous.name} to ${current.name}`,
    body: [
      `<p class="subject"><strong>${escapeHtml(current.model.protocol.name)}</strong>: Assessment ${escapeHtml(previous.name)} compared with ${escapeHtml(current.name)}</p>`,
      `<p class="state ${state}">${added > 0 ? "New Breach" : not_judged > 0 ? "Incomplete" : "No new Breach"}</p>`,
      `<h1>${escapeHtml(headline)}</h1>`,
      `<p class="lede">Counted once per invariant per tested value: ${added} added, ${fixed} fixed, ${unchanged} still breaking${not_judged > 0 ? `, ${not_judged} that cannot be compared` : ""}.</p>`,
      `<ul>${[
        changedLine(input.programChanged, "The program binary changed.", "The program binary is the same, byte for byte.", "Whether the program binary changed is not recorded."),
        changedLine(
          input.simulationChanged,
          "The simulation changed too, so a difference below may come from it and not from the program.",
          "The simulation is the same.",
          "Whether the simulation changed is not recorded."
        )
      ]
        .map((line) => `<li>${line}</li>`)
        .join("")}</ul>`,
      ...(comparison.changes.length > 0 && oneAxis
        ? [
            "<h2>Change at each tested value</h2>",
            ...(table.axes[0] ? [`<p class="note">Values of ${code(table.axes[0])}, in the order the sweep lists them.</p>`] : []),
            valueMapTable(
              table,
              invariants.map((invariant) => ({
                invariant,
                cells: table.values.map((value) => {
                  const change = comparison.changes.find((entry) => entry.invariant === invariant && entry.value === value.label);
                  return change ? { ...CELL[change.change], detail: "" } : { cls: "c-blank", mark: "No Breach", detail: "" };
                })
              })),
              "Breaches added, fixed and still breaking"
            )
          ]
        : []),
      ...SECTIONS.flatMap(([kind, title]) => changeSection(input, kind, title)),
      ...gapLines(delta),
      ...metricMoves(delta),
      '<p class="note">A Breach counts as fixed only where its invariant passed a Firing Check and every run finished. This is simulation evidence for these values and seeds, not audit signoff.</p>'
    ]
  });
}

function changedLine(changed: boolean | null, yes: string, no: string, unknown: string): string {
  return changed === null ? unknown : changed ? yes : no;
}

function changeSection({ current, table, comparison }: DeltaPageInput, kind: BreachChangeKind, title: string): string[] {
  const changes = comparison.changes.filter((change) => change.change === kind);
  if (changes.length === 0) return [];
  const axis = table.axes.length === 1 ? `${table.axes[0]} ` : "";
  const items = changes.map((change) => {
    const at = table.axes.length > 0 ? ` at ${axis}${change.value}` : "";
    const index = table.values.findIndex((value) => value.label === change.value);
    const cell = table.rows.find((row) => row.invariant === change.invariant)?.cells[index];
    const command =
      kind === "added" && cell?.state === "broke" && cell.seed !== null
        ? breachReplayCommand(
            current.context.engine_version,
            cell.seed,
            change.coordinate,
            current.model.reproduction.flows_per_iteration
          )
        : null;
    return (
      `<li><strong>${code(change.invariant)}${escapeHtml(at)}</strong>` +
      `<p>Before: ${escapeHtml(change.previous)}. Now: ${escapeHtml(change.current)}.</p>` +
      `${command ? commandBlock(command, `replay ${change.invariant}${at}`) : ""}</li>`
    );
  });
  return [`<h2>${title}</h2>`, `<ul class="gaps">${items.join("\n")}</ul>`];
}

function gapLines(delta: Delta): string[] {
  const lines = [
    ...delta.gaps_opened.map((subject) => `No longer tested: ${code(subject)}`),
    ...delta.gaps_closed.map((subject) => `Now tested: ${code(subject)}`),
    ...delta.new_instructions.map((entry) => `New instruction ${code(entry.instruction)}, ${entry.exercised ? "exercised" : "not exercised"}`)
  ];
  return lines.length > 0 ? ["<h2>What is tested</h2>", `<ul>${lines.map((line) => `<li>${line}</li>`).join("")}</ul>`] : [];
}

function metricMoves(delta: Delta): string[] {
  if (delta.metric_moves.length === 0) return ["<h2>Figures</h2>", "<p>No figure moved.</p>"];
  const show = (value: string | number | boolean | null) => (value === null ? "none" : String(value));
  const rows = delta.metric_moves
    .map(
      (move) =>
        `<tr><th scope="row">${code(move.metric)}</th><td>${escapeHtml(show(move.previous))}</td><td>${escapeHtml(show(move.current))}</td></tr>`
    )
    .join("\n");
  return [
    "<h2>Figures</h2>",
    `<details><summary>${plural(delta.metric_moves.length, "figure")} moved</summary><div class="in">` +
      '<div class="scroll" tabindex="0" role="region" aria-label="Figures that moved"><table>' +
      '<thead><tr><th scope="col">Figure</th><th scope="col">Before</th><th scope="col">Now</th></tr></thead>' +
      `<tbody>\n${rows}\n</tbody></table></div></div></details>`
  ];
}
