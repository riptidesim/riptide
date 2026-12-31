// The Blocker Report as a page: nothing ran, the command that failed, and what
// would unblock each Gap. Like the report itself, it says nothing about how
// the program behaves.

import { code, commandBlock, html, joined, plural, renderPage } from "./html-page.js";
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
      html`<p class="subject"><strong>Blocker Report</strong></p>`,
      html`<p class="state warn">Blocked</p>`,
      html`<h1>Nothing ran, so there is no result</h1>`,
      html`<p class="lede">${waiting ? `${waiting} could not be tested. ` : ""}This says nothing about whether the program is safe.</p>`,
      html`<section class="first" aria-labelledby="failed">
<h2 id="failed">What failed</h2>
<p>${report.blocker.error}</p>
${commandBlock(report.blocker.command, "the command that failed")}
</section>`,
      html`<h2>What would unblock it</h2>`,
      html`<ul class="gaps">${[...causes.values()].map(
        (cause) =>
          html`<li><strong>${cause.unblock}</strong><p>${cause.reason}</p><p class="note">Not tested because of this: ${joined(cause.subjects.map(code), ", ")}</p></li>`
      )}</ul>`,
      ...(report.scope_declaration.length > 0 ? [html`<h2>What was assumed</h2>`, assumptionList(report.scope_declaration)] : []),
      html`<p class="note">Depth: ${report.depth}. Skill ${report.skill_version}, Engine ${report.engine_version}.</p>`
    ]
  });
}
