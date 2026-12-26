// The Blocker Report as a page: nothing ran, the command that failed, and what
// would unblock each Gap. Like the report itself, it says nothing about how
// the program behaves.

import { code, commandBlock, escapeHtml, plural, renderPage } from "./html-page.js";
import type { BlockerReport } from "./outputs.js";
import { assumptionList } from "./render-html.js";

export function renderBlockerReportHtml(report: BlockerReport): string {
  const { instructions, actors } = report.not_exercised;
  const waiting = [
    ...(instructions.length > 0 ? [plural(instructions.length, "instruction")] : []),
    ...(actors.length > 0 ? [plural(actors.length, "actor")] : [])
  ].join(" and ");
  // Gaps often share one cause; say it once, over everything it blocks.
  const causes = new Map<string, { reason: string; unblock: string; subjects: string[] }>();
  for (const gap of report.gaps) {
    const key = JSON.stringify([gap.reason, gap.unblock]);
    const cause = causes.get(key) ?? { reason: gap.reason, unblock: gap.unblock, subjects: [] };
    cause.subjects.push(gap.subject);
    causes.set(key, cause);
  }
  return renderPage({
    title: "Blocker Report",
    body: [
      '<p class="subject"><strong>Blocker Report</strong></p>',
      '<p class="state warn">Blocked</p>',
      "<h1>Nothing ran, so there is no result</h1>",
      `<p class="lede">${waiting ? `${waiting} could not be tested. ` : ""}This says nothing about whether the program is safe.</p>`,
      '<section class="first" aria-labelledby="failed">',
      '<h2 id="failed">What failed</h2>',
      `<p>${escapeHtml(report.blocker.error)}</p>`,
      commandBlock(report.blocker.command, "the command that failed"),
      "</section>",
      "<h2>What would unblock it</h2>",
      `<ul class="gaps">${[...causes.values()]
        .map(
          (cause) =>
            `<li><strong>${escapeHtml(cause.unblock)}</strong><p>${escapeHtml(cause.reason)}</p>` +
            `<p class="note">Not tested because of this: ${cause.subjects.map(code).join(", ")}</p></li>`
        )
        .join("\n")}</ul>`,
      ...(report.scope_declaration.length > 0
        ? [`<h2>What was assumed</h2>`, assumptionList(report.scope_declaration)]
        : []),
      `<p class="note">Depth: ${escapeHtml(report.depth)}. Skill ${escapeHtml(report.skill_version)}, Engine ${escapeHtml(report.engine_version)}.</p>`
    ]
  });
}
