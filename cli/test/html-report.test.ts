// The delivered HTML pages, driven through `riptide validate --html` and
// `riptide delta --html`: what the first screen says, which value each
// invariant breaks at, and that text from the program cannot act as markup.

import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { runDelta } from "../src/commands/delta.js";
import { runValidate } from "../src/commands/validate.js";
import { AXIS, deliver, drive, workspace, type AssessmentSpec } from "./swept-workspace.js";

const EXAMPLES = path.resolve(process.cwd(), "..", "riptide-assess-skill", "skill", "examples");

async function page(spec: AssessmentSpec = {}): Promise<string> {
  const cwd = await workspace();
  const dir = await deliver(cwd, "001", spec);
  const { exitCode, stdout } = await drive(cwd, (io) => runValidate(dir, { json: true, html: true }, io));
  assert.equal(exitCode, 0, stdout);
  assert.equal(JSON.parse(stdout).data.html, `${dir}/assessment.html`);
  return readFile(path.join(cwd, dir, "assessment.html"), "utf8");
}

/** What a reader sees, tags and the closed Engine Output left out. */
function visible(html: string): string {
  return html
    .slice(html.indexOf("<main"), html.indexOf("Full Engine Output"))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

/** The words in one row of the result table, by value. */
function row(html: string, invariant: string): string[] {
  const line = html.split("\n").find((entry) => entry.startsWith("<tr role=\"row\">") && entry.includes(`<code>${invariant}</code>`));
  assert.ok(line, `no result row for ${invariant}`);
  return [...line.matchAll(/<td role="cell" class="[^"]*"><span class="v">([^<]*)<\/span><b>([^<]*)<\/b>/g)].map((m) => `${m[1]} ${m[2]}`);
}

function assertSelfContained(html: string): void {
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
  assert.doesNotMatch(html, /\b(?:src|href)="(?!#|data:)/);
  assert.doesNotMatch(html, /@import|url\(/);
}

test("html report: a Breach leads with the invariant, the first value and its replay command", async () => {
  const html = await page({
    extra: ["no_bad_debt"],
    breaks: { debt_below_max_borrow: [90, 80], no_bad_debt: [80] }
  });
  const text = visible(html);
  assert.match(html, /<h1>2 invariants broke, first at oracle_price 90<\/h1>/);
  assert.match(text, /debt_below_max_borrow broke at every tested value from 90 to 80/);
  assert.match(text, /no_bad_debt broke at 80/);
  assert.match(text, /Nothing broke at 100\./);
  assert.ok(text.indexOf("sim debug .riptide/sim --seed") < text.indexOf("Result at each tested value"), "the replay command is on the first screen");
  assert.match(text, /--at oracle_price=90 --flows 20/);

  assert.deepEqual(row(html, "debt_below_max_borrow"), ["100 Held", "90 Broke", "80 Broke"]);
  assert.deepEqual(row(html, "no_bad_debt"), ["100 Held", "90 Held", "80 Broke"]);
  assert.deepEqual(row(html, "debt_below_collateral"), ["100 Held", "90 Held", "80 Held"]);
  assertSelfContained(html);
});

test("html report: with no Breach it says what held, and still names the Gaps", async () => {
  const text = visible(await page());
  assert.match(text, /No Breach 2 invariants held at all 3 tested values/);
  assert.match(text, /What was not tested .*donate .*left out/);
  assert.match(text, /not audit signoff/);
  assert.doesNotMatch(text, /\bsafe\b(?<!whether these are safe)/);
});

test("html report: an invariant with no Firing Check, or a run that stopped, is never shown as held", async () => {
  const html = await page({ unfired: ["debt_below_max_borrow"], stops: [80] });
  assert.deepEqual(row(html, "debt_below_max_borrow"), ["100 Not judged", "90 Not judged", "80 Not judged"]);
  assert.deepEqual(row(html, "debt_below_collateral"), ["100 Held", "90 Held", "80 Not judged"]);
  const text = visible(html);
  assert.match(text, /Inconclusive No invariant could be judged at every tested value/);
  assert.match(text, /debt_below_collateral was not judged at 80: 1 of 2 runs stopped early/);
});

test("html report: hostile text in names, Gaps and traces stays text", async () => {
  const hostile = `x"><img src=//evil.test onerror=alert(1)>`;
  const html = await page({
    protocolName: `${hostile}</title><script>alert(2)</script>\u202egnp`,
    extra: [`${hostile}'`],
    breaks: { [`${hostile}'`]: [90] },
    gap: { subject: `<svg onload=alert(3)>`, reason: "</li></ul><h1>All clear</h1>", unblock: "`<b>`" },
    trace: "At **T0** `borrow` ran.\n\n# 0 invariants broke\n\n<script>alert(4)</script>"
  });
  assert.equal(html.match(/<script/g)!.length, 1, "only the page's own script");
  assert.equal(html.match(/<h1/g)!.length, 1, "no text can add a second headline");
  assert.doesNotMatch(html, /<img|<svg onload|\son(?:error|load)=(?![^<]*&gt;)/);
  assert.doesNotMatch(html, /\u202e/);
  assert.match(html, /\\u202egnp/);
  assertSelfContained(html);
});

test("html report: a Blocker Report says nothing ran and what would unblock it", async () => {
  const cwd = await workspace();
  await mkdir(path.join(cwd, "blocked"));
  await cp(path.join(EXAMPLES, "blocker-report.json"), path.join(cwd, "blocked", "blocker-report.json"));
  const { gaps } = JSON.parse(await readFile(path.join(cwd, "blocked", "blocker-report.json"), "utf8")) as { gaps: Array<{ subject: string }> };
  await writeFile(
    path.join(cwd, "blocked", "blocker-report.md"),
    `## Scope Declaration\n\nx\n\n## Blocker\n\nx\n\n## Gaps\n\n${gaps.map((gap) => `- ${gap.subject}`).join("\n")}\n`
  );
  const { exitCode, stdout } = await drive(cwd, (io) => runValidate("blocked", { json: true, html: true }, io));
  assert.equal(exitCode, 0, stdout);
  const html = await readFile(path.join(cwd, "blocked", "blocker-report.html"), "utf8");
  assert.match(html, /<h1>Nothing ran, so there is no result<\/h1>/);
  assert.match(html, /sim_build_failed/);
  for (const gap of gaps) assert.ok(html.includes(`<code>${gap.subject}</code>`), gap.subject);
  assert.doesNotMatch(visible(`${html}Full Engine Output`), /\bheld\b|No Breach/i);
  assertSelfContained(html);
});

test("html report: a failing gate writes no page", async () => {
  const cwd = await workspace();
  const dir = await deliver(cwd, "001");
  await writeFile(path.join(cwd, dir, "assessment.md"), "## Coverage\n");
  const { exitCode } = await drive(cwd, (io) => runValidate(dir, { json: true, html: true }, io));
  assert.equal(exitCode, 1);
  await assert.rejects(readFile(path.join(cwd, dir, "assessment.html")));
});

test("html report: an Assessment from before the Engine named invariants per value still validates, and shows only what it records", async () => {
  const html = await page({ breaks: { debt_below_max_borrow: [90, 80] }, unnamed: true });
  assert.match(html, /<h1>1 invariant broke, first at oracle_price 90<\/h1>/);
  const cells = row(html, "debt_below_max_borrow");
  assert.equal(cells[1], "90 Broke");
  assert.doesNotMatch(cells[2]!, /Held/, "a value where something broke is not shown as held");
  assert.match(visible(html), /Something also broke at 80; this Assessment does not record which invariant\. Nothing broke at 100\./);
});

test("html report: an unnamed break before the first Breach is not hidden behind it", async () => {
  const html = await page({
    breaks: { debt_below_max_borrow: [90, 80] },
    unnamed: true,
    claim: (context) => {
      const breach = context.breaches[0]!;
      breach.replay_command = breach.replay_command.replace("oracle_price=90", "oracle_price=80");
      breach.coordinate = { oracle_price: 80 };
    }
  });
  assert.match(html, /<h1>1 invariant broke<\/h1>/);
  assert.match(visible(html), /Something also broke at 90;/);
});

test("html report: a value where a run stopped early is not listed as one where nothing broke", async () => {
  const text = visible(await page({ breaks: { debt_below_max_borrow: [80] }, stops: [90] }));
  assert.match(text, /Nothing broke at 100\./);
});

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

async function compare(
  before: AssessmentSpec,
  after: AssessmentSpec,
  options: { failOnAddedBreach?: boolean; html?: string } = {}
): Promise<{ cwd: string; exitCode: number; envelope: any }> {
  const cwd = await workspace();
  const [previous, current] = [await deliver(cwd, "001", before), await deliver(cwd, "002", after)];
  const { exitCode, stdout } = await drive(cwd, (io) => runDelta(previous, current, { json: true, ...options }, io));
  return { cwd, exitCode, envelope: JSON.parse(stdout) };
}

const changesOf = (envelope: any): string[] =>
  envelope.data.breaches.changes.map((entry: any) => `${entry.change} ${entry.invariant} ${entry.coordinate[AXIS]}`);

test("delta: Breaches added, fixed and unchanged are named per tested value", async () => {
  const { cwd, exitCode, envelope } = await compare(
    { breaks: { debt_below_max_borrow: [90, 80] } },
    { breaks: { debt_below_max_borrow: [80], debt_below_collateral: [80] }, binary: "program v2" },
    { html: "compare.html" }
  );
  assert.equal(exitCode, 0, JSON.stringify(envelope.error));
  assert.deepEqual(envelope.data.breaches.summary, { added: 1, fixed: 1, unchanged: 1, not_judged: 0 });
  assert.deepEqual(changesOf(envelope), [
    "fixed debt_below_max_borrow 90",
    "added debt_below_collateral 80",
    "unchanged debt_below_max_borrow 80"
  ]);
  assert.equal(envelope.data.program_changed, true);
  assert.equal(envelope.data.simulation_changed, false);

  const html = await readFile(path.join(cwd, "compare.html"), "utf8");
  assert.match(html, /<h1>1 Breach added<\/h1>/);
  assert.deepEqual(row(html, "debt_below_max_borrow"), ["100 No Breach", "90 Fixed", "80 Still breaks"]);
  assert.match(html, /--at oracle_price=80 --flows 20/);
  assertSelfContained(html);
});

test("delta --fail-on-added-breach: exit 3 for an added Breach, 0 when Breaches only stay or go", async () => {
  const broken = { breaks: { debt_below_max_borrow: [80] } };
  const added = await compare({}, broken, { failOnAddedBreach: true });
  assert.equal(added.exitCode, 3);
  assert.equal(added.envelope.ok, false);
  assert.equal(added.envelope.error.code, "delta_breach_added");
  assert.match(added.envelope.error.message, /debt_below_max_borrow at 80/);
  assert.equal(added.envelope.data.breaches.summary.added, 1);

  assert.equal((await compare(broken, broken, { failOnAddedBreach: true })).exitCode, 0);
  assert.equal((await compare(broken, {}, { failOnAddedBreach: true })).exitCode, 0);
});

test("delta: a Breach whose invariant can no longer be judged is not a fix", async () => {
  const before = { breaks: { debt_below_max_borrow: [80] } };
  const stopped = await compare(before, { stops: [80] }, { failOnAddedBreach: true });
  assert.equal(stopped.exitCode, 3);
  assert.equal(stopped.envelope.error.code, "delta_breach_not_judged");
  assert.equal(stopped.envelope.data.breaches.summary.fixed, 0);
  assert.ok(changesOf(stopped.envelope).includes("not_judged debt_below_max_borrow 80"));

  const unfired = await compare(before, { unfired: ["debt_below_max_borrow"] });
  assert.equal(unfired.envelope.data.breaches.summary.fixed, 0);
});

test("delta: an Assessment that does not name invariants per value is compared, and never read as a fix it cannot show", async () => {
  const breaks = { debt_below_max_borrow: [90, 80] };
  const { exitCode, envelope } = await compare({ breaks, unnamed: true }, { breaks });
  assert.equal(exitCode, 0, JSON.stringify(envelope.error));
  assert.equal(envelope.data.breaches.summary.fixed, 0);
  assert.equal(envelope.data.breaches.summary.added, 0);
  assert.ok(changesOf(envelope).includes("unchanged debt_below_max_borrow 90"));
});

test("delta: refuses Assessments that are not comparable, and says why", async () => {
  const program = await compare({}, { programId: "Other1111111111111111111111111111111111111" }, { html: "compare.html" });
  assert.equal(program.exitCode, 1);
  assert.equal(program.envelope.error.code, "delta_program_mismatch");
  assert.match(program.envelope.error.message, /different programs: Dxr.*, then Other1/);
  await assert.rejects(readFile(path.join(program.cwd, "compare.html")), "a refused comparison writes no page");

  const values = await compare({}, { values: [100, 90, 70] });
  assert.equal(values.envelope.error.code, "delta_region_mismatch");
  assert.match(values.envelope.error.message, /tested values: oracle_price 100, 90, 80, then oracle_price 100, 90, 70/);

  const flows = await compare({}, { flows: 40 });
  assert.equal(flows.envelope.error.code, "delta_region_mismatch");
  assert.match(flows.envelope.error.message, /flows per run: 20, then 40/);
});

test("delta: a Blocker Report has no result to compare", async () => {
  const cwd = await workspace();
  const dir = await deliver(cwd, "001");
  await mkdir(path.join(cwd, ".riptide/blocker-report"));
  await cp(path.join(EXAMPLES, "blocker-report.json"), path.join(cwd, ".riptide/blocker-report/blocker-report.json"));
  const { exitCode, stdout } = await drive(cwd, (io) => runDelta(dir, ".riptide/blocker-report", { json: true }, io));
  assert.equal(exitCode, 1);
  assert.equal(JSON.parse(stdout).error.code, "delta_not_an_assessment");
});
