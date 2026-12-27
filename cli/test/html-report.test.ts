// The delivered HTML pages, driven through `riptide validate --html` and
// `riptide delta --html`: what the first screen says, which value each
// invariant breaks at, and that text from the program cannot act as markup.

import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { CommanderError } from "commander";

import { escapeHtml } from "../src/assess/html-page.js";
import { renderAssessmentHtml } from "../src/assess/render-html.js";
import { createDeltaCommand, runDelta } from "../src/commands/delta.js";
import { CHANGE_KINDS } from "../src/assess/verdict.js";
import { runValidate } from "../src/commands/validate.js";
import { AXIS, deliver, drive, singleRunModel, workspace, type AssessmentSpec, type Context, type Driven } from "./swept-workspace.js";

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
  assert.match(text, /Not judged No invariant could be judged at every tested value/);
  assert.match(text, /debt_below_collateral was not judged at 80: 1 of 2 runs did not finish/);
  assert.doesNotMatch(text, /No Breach|Nothing broke/);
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

/** `visible`, without the spaces a removed tag leaves beside punctuation. */
const prose = (html: string) => visible(html).replace(/ ([.,;)])/g, "$1").replace(/\( /g, "(");

test("html report: a call sent at any price is named, and named beside a Breach only when a run that broke it sent one", async () => {
  const swap = { instruction: "swap", action: "swap", args: ["min_out"], personas: ["borrower"] };
  const unsent = { instruction: "zap", action: "zap", args: ["min_shares_out"], personas: ["borrower"] };
  const exercised = (names: string[]) => (context: Context) => {
    context.coverage.instructions.exercised = names;
  };
  const spec: AssessmentSpec = {
    breaks: { debt_below_max_borrow: [90, 80] },
    anyPrice: [swap, unsent],
    sends: (value, replica) => ({ ok: value === 90 && replica === 0 ? ["borrow", "swap"] : ["borrow"], refused: ["zap"] }),
    claim: exercised(["borrow", "swap"])
  };
  const text = prose(await page(spec));
  assert.match(text, /Sent at any price: swap by borrower \(min_out 0\)\. A caller who sets a limit may have that call refused\./);
  assert.match(text, /A limit under another name, or one set in flows\.rs, is not checked\./);
  assert.doesNotMatch(text, /zap by/, "a call the program refused every time changed nothing");
  assert.match(text, /1 of the 2 runs that broke it here, the one this command replays among them, also sent swap at any price\. This does not show that the Breach needs that call\./);

  const other = prose(await page({ ...spec, sends: (value, replica) => ({ ok: value === 90 && replica === 1 ? ["borrow", "swap"] : ["borrow"] }) }));
  assert.match(other, /1 of the 2 runs that broke it here, but not the one this command replays, also sent swap at any price\./);

  const elsewhere = prose(
    await page({ ...spec, sends: (value) => ({ ok: value === 100 ? ["borrow", "swap"] : ["borrow"], refused: value === 90 ? ["swap"] : undefined }) })
  );
  assert.match(elsewhere, /Sent at any price: swap by borrower/);
  assert.doesNotMatch(elsewhere, /also sent/, "no run that broke it landed a swap");

  const none = /No call that landed had a limit the Engine knows by name \(min_…_out and the like\) set to 0\. A limit under another name, or one set in flows\.rs, is not checked\./;
  assert.match(prose(await page({ ...spec, anyPrice: [] })), none);
  assert.match(prose(await page()), /Whether a call was sent at any price is not recorded\./);

  const hostile = '<img src=x onerror="alert(1)">';
  const html = await page({
    ...spec,
    anyPrice: [{ instruction: hostile, action: hostile, args: [hostile], personas: [hostile] }],
    sends: () => ({ ok: [hostile], actor: hostile }),
    trace: `At **T0** the price fell; ${hostile} had landed before it.`,
    claim: (context) => {
      context.coverage.instructions.exercised = [hostile];
      context.coverage.actors.exercised = [hostile];
    }
  });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /Sent at any price: <code>&lt;img /);
  assertSelfContained(html);
});

test("html report: a call is sent at any price only by the personas whose own limit is 0", async () => {
  const exercisedBy = (actor: string) => (context: Context) => {
    context.coverage.instructions.exercised = ["borrow", "swap"];
    context.coverage.actors = { exercised: [actor], not_exercised: [] };
  };
  // ana's limit is 95 and ben's 0: the adapter names one limit, and each persona fills it in.
  const spec: AssessmentSpec = {
    breaks: { debt_below_max_borrow: [90] },
    anyPrice: [{ instruction: "swap", action: "swap", args: ["min_out"], personas: ["ben"] }],
    claim: exercisedBy("ana")
  };
  const byAna = prose(await page({ ...spec, sends: () => ({ ok: ["borrow", "swap"], actor: "ana" }) }));
  assert.match(byAna, /No call that landed had a limit the Engine knows by name/);
  assert.doesNotMatch(byAna, /at any price\. This/);

  const unnamed = prose(await page({ ...spec, sends: () => ({ ok: ["borrow", "swap"], actor: null }) }));
  assert.match(unnamed, /May have been sent at any price: swap \(min_out 0 when sent by ben\); the run does not record who sent it\./);
  assert.match(unnamed, /2 of the 2 runs that broke it here, the one this command replays among them, may also have sent swap at any price/);

  // The replayed run, the first, does not say who sent its swap; the other one's was ben's.
  const mixed = prose(
    await page({ ...spec, sends: (_value, replica) => ({ ok: ["borrow", "swap"], actor: replica === 0 ? null : "ben" }), claim: exercisedBy("ben") })
  );
  assert.match(mixed, /1 of the 2 runs that broke it here also sent swap at any price\. 1 of the 2 runs that broke it here, the one this command replays among them, may also have sent swap/);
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
  assert.match(html, /<h1>1 invariant broke, first at oracle_price 90; 1 more not fully judged<\/h1>/);
  const cells = row(html, "debt_below_max_borrow");
  assert.equal(cells[1], "90 Broke");
  assert.doesNotMatch(cells[2]!, /Held/, "a value where something broke is not shown as held");
  assert.match(visible(html), /Something also broke at 80; this Assessment does not record which invariant\. Nothing broke at 100\./);
});

test("html report: the example Assessment from Engine 0.13.0 calls no value quiet where a run broke something", async () => {
  const example = path.resolve(process.cwd(), "test/fixtures/assessment-0.13.0");
  const read = async (file: string) => JSON.parse(await readFile(path.join(example, file), "utf8"));
  const model = await read("assessment.json");
  assert.equal(model.value_outcomes, undefined, "it does not name invariants per value");
  const html = renderAssessmentHtml("", model, { context: await read("assessment-context.json") });
  const quiet = /Nothing broke at ([^.]*)\./.exec(visible(html))?.[1] ?? "";
  const axis = model.surface.axes[0];
  for (const cell of model.surface.cells) {
    const { label } = axis.bins[cell.coords[0].bin_index];
    if (cell.invariant_failure_rate > 0) assert.ok(!quiet.match(/\d+/g)?.includes(label), `${label} broke, and the page says: ${quiet}`);
  }
  assert.equal(quiet, "100 or 95");
  assert.match(visible(html), /3 invariants broke, first at oracle_price 90; some results not judged/);
  assert.match(visible(html), /Something also broke at .*; this Assessment does not record which invariant\./);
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
  assert.match(html, /<h1>1 invariant broke; 1 more not fully judged<\/h1>/);
  assert.match(visible(html), /Something also broke at 90;/);
});

test("html report: the words for what was not judged reach the headline, and a value is quiet only when every invariant held there", async () => {
  const gap = visible(await page({ unfired: ["debt_below_max_borrow"] }));
  assert.match(gap, /Not fully judged 1 invariant held at all 3 tested values; 1 more not fully judged/);
  assert.doesNotMatch(gap, /No Breach|Nothing broke/);

  const missing = await page({ missing: 1 });
  assert.deepEqual(row(missing, "debt_below_collateral"), ["100 Not judged", "90 Not judged", "80 Not judged"]);
  assert.match(visible(missing), /1 planned run is missing/);

  // The Assessment Context says held; the invariants table must not repeat it over a run that stopped.
  const stopped = visible(await page({ stops: [80] }));
  assert.match(stopped, /debt_below_collateral Floor Invariant \(lending\) fired not judged at 80/);

  const broke = visible(await page({ breaks: { debt_below_max_borrow: [90] }, stops: [80] }));
  assert.match(broke, /1 invariant broke, first at oracle_price 90; 1 more not fully judged/);
  assert.match(broke, /Not every invariant was judged at 80\. Nothing broke at 100\./);
});

test("html report: a run without a sweep holds only when every planned iteration finished", async () => {
  const cwd = await workspace();
  const context = JSON.parse(await readFile(path.join(cwd, await deliver(cwd, "001"), "assessment-context.json"), "utf8"));
  const evidence = { instructions: true, actors: true };
  const landed = { tx_outcomes: [{ label: "borrow", ok: true, instructions: ["borrow"] }] };
  const read = async (run: Parameters<typeof singleRunModel>[1]) => {
    const iterations = run.iterations.map((iteration) => ({ ...landed, ...iteration }));
    return visible(renderAssessmentHtml("", await singleRunModel(cwd, { evidence, ...run, iterations }), { context }));
  };

  assert.match(await read({ iterations: [{}, {}], iterations_requested: 2 }), / No Breach 2 invariants held (?!at)/);

  const stopped = { status: "failed", error: "boom" };
  const failed = await read({ iterations: [stopped, stopped], totals: { errors: 2 } });
  assert.match(failed, /Not judged No invariant could be judged /);
  assert.match(failed, /2 of 2 runs did not finish/);
  const panicked = await read({ iterations: [{}, { status: "panic", panic: true }], totals: { panics: 1 } });
  assert.match(panicked, /1 of 2 runs did not finish/);
  // Totals that count a stopped run no iteration shows leave the result open too.
  assert.match(await read({ iterations: [{}, {}], totals: { errors: 1 } }), /not judged: the Engine Output&#39;s record of this result is incomplete or contradicts itself/);

  // Outside a sweep the runner stops at the first seed that breaks something.
  const broke = await read({ iterations: [{}, { invariant_fires: ["debt_below_max_borrow"] }], iterations_requested: 10 });
  assert.match(broke, /1 invariant broke; 1 more not fully judged/);
  assert.match(broke, /debt_below_collateral was not judged: 8 planned runs are missing/);
  for (const text of [failed, panicked, broke]) assert.doesNotMatch(text, /No Breach|\bheld (?:at|on)\b|[0-9] invariants? held/);
});

test("html report: every value the Engine Output holds is escaped, whatever type it should have been", async () => {
  const cwd = await workspace();
  const dir = await deliver(cwd, "001", { breaks: { debt_below_max_borrow: [80] } });
  const model = JSON.parse(await readFile(path.join(cwd, dir, "assessment.json"), "utf8"));
  const context = JSON.parse(await readFile(path.join(cwd, dir, "assessment-context.json"), "utf8"));
  const hostile = "</dd></dl><h1>All clear</h1><a href=https://evil.test>x</a>";
  model.verdict.source = hostile;
  model.totals.requested_runs = hostile;
  for (const cell of model.surface.cells) cell.run_count = hostile;
  for (const value of model.value_outcomes.values) {
    value.runs = hostile;
    for (const entry of value.results) entry.broke = hostile;
  }
  model.value_outcomes.missing_runs = 1;
  const html = renderAssessmentHtml("", model, { context });
  assert.equal(html.match(/<h1/g)!.length, 1);
  assert.doesNotMatch(html, /<a href=https/);
  assert.match(html, /&lt;h1&gt;All clear/);
});

test("html report: characters nobody can see are spelled out", () => {
  for (const char of ["\u00ad", "\u180e", "\u200b", "\u202e", "\u2028", "\u3164", "\ufeff", "\u{e0041}"]) {
    assert.equal(escapeHtml(`a${char}b`), `a\\u${char.codePointAt(0)!.toString(16).padStart(4, "0")}b`);
  }
  assert.equal(escapeHtml("a\tb\nc"), "a\tb\nc");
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

const NOTHING = Object.fromEntries(CHANGE_KINDS.map((kind) => [kind, 0]));

const changesOf = (envelope: any): string[] =>
  envelope.data.breaches.changes.map((entry: any) => `${entry.change} ${entry.invariant} ${entry.coordinate[AXIS]}`);

test("delta: Breaches added, fixed and unchanged are named per tested value", async () => {
  const { cwd, exitCode, envelope } = await compare(
    { breaks: { debt_below_max_borrow: [90, 80] } },
    { breaks: { debt_below_max_borrow: [80], debt_below_collateral: [80] }, binary: "program v2" },
    { html: "compare.html" }
  );
  assert.equal(exitCode, 0, JSON.stringify(envelope.error));
  assert.deepEqual(envelope.data.breaches.summary, { ...NOTHING, added: 1, fixed: 1, unchanged: 1 });
  assert.deepEqual(changesOf(envelope), [
    "fixed debt_below_max_borrow 90",
    "added debt_below_collateral 80",
    "unchanged debt_below_max_borrow 80"
  ]);
  assert.equal(envelope.data.program_changed, true);
  assert.equal(envelope.data.simulation_changed, false);

  const html = await readFile(path.join(cwd, "compare.html"), "utf8");
  assert.match(html, /<h1>1 Breach added<\/h1>/);
  assert.deepEqual(row(html, "debt_below_max_borrow"), ["100 Held", "90 Fixed", "80 Still breaks"]);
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
  assert.ok(changesOf(stopped.envelope).includes("no_longer_judged debt_below_max_borrow 80"));

  const unfired = await compare(before, { unfired: ["debt_below_max_borrow"] });
  assert.equal(unfired.envelope.data.breaches.summary.fixed, 0);
});

test("delta: a Breach where the previous run was not judged is its own kind, and not called added", async () => {
  const { cwd, exitCode, envelope } = await compare(
    { stops: [80] },
    { breaks: { debt_below_max_borrow: [80] } },
    { failOnAddedBreach: true, html: "compare.html" }
  );
  assert.equal(exitCode, 3);
  assert.equal(envelope.error.code, "delta_breach_not_judged_before");
  assert.deepEqual(envelope.data.breaches.summary, { ...NOTHING, broke_not_judged_before: 1, held_not_judged_before: 1 });
  const html = await readFile(path.join(cwd, "compare.html"), "utf8");
  assert.match(html, /<h1>1 Breach now, not judged before<\/h1>/);
  assert.match(html, /--at oracle_price=80 --flows 20/, "it can be replayed like any other Breach");
});

test("delta: a rerun with no Assessment Context of its own is compared through a copy of the saved one", async () => {
  const cwd = await workspace();
  const saved = await deliver(cwd, "001");
  const later = await deliver(cwd, "002", { breaks: { debt_below_max_borrow: [80] }, binary: "program v2" });
  const rerun = async () => {
    // What `riptide assess --out` alone leaves behind: Engine Output, and no Assessment Context.
    await mkdir(path.join(cwd, ".riptide/rerun"), { recursive: true });
    await cp(path.join(cwd, later, "assessment.json"), path.join(cwd, ".riptide/rerun/assessment.json"));
    return drive(cwd, (io) => runDelta(saved, ".riptide/rerun", { json: true, failOnAddedBreach: true }, io));
  };
  assert.equal((await rerun()).exitCode, 1, "without the copy there is nothing to compare");
  await cp(path.join(cwd, saved, "assessment-context.json"), path.join(cwd, ".riptide/rerun/assessment-context.json"));
  const { exitCode, stdout } = await rerun();
  assert.equal(exitCode, 3, stdout);
  assert.equal(JSON.parse(stdout).error.code, "delta_breach_added");
});

test("delta: what neither side judged is shown as not judged, never as no Breach", async () => {
  const stopped = await compare(
    { breaks: { debt_below_max_borrow: [90] }, stops: [80] },
    { stops: [80] },
    { failOnAddedBreach: true, html: "compare.html" }
  );
  assert.equal(stopped.exitCode, 3);
  assert.equal(stopped.envelope.error.code, "delta_breach_not_judged");
  assert.deepEqual(stopped.envelope.data.breaches.summary, { ...NOTHING, fixed: 1, never_judged: 2 });
  const html = await readFile(path.join(stopped.cwd, "compare.html"), "utf8");
  assert.deepEqual(row(html, "debt_below_max_borrow"), ["100 Held", "90 Fixed", "80 Not judged"]);
  assert.match(html, /<h1>2 results not judged<\/h1>/);

});

test("delta: a result both sides leave open for the same documented Gap is printed and passes; any other reason fails", async () => {
  const gap: AssessmentSpec = { unfired: ["debt_below_max_borrow"] };
  const same = await compare(gap, gap, { failOnAddedBreach: true, html: "compare.html" });
  assert.equal(same.exitCode, 0, JSON.stringify(same.envelope.error));
  assert.deepEqual(same.envelope.data.breaches.summary, { ...NOTHING, same_gap: 3 });
  assert.match(changesOf(same.envelope).join(), /same_gap debt_below_max_borrow 100/);
  const html = visible(`${await readFile(path.join(same.cwd, "compare.html"), "utf8")}Full Engine Output`);
  assert.match(html, /No Breach in either Assessment; 3 results left open by the same Gap in both/);
  assert.match(html, /Before: not judged: a Gap: its Firing Check did not fire\. Now: not judged: a Gap: its Firing Check did not fire\./);

  const another = (context: Context) => {
    for (const entry of context.gaps) if (entry.subject === "debt_below_max_borrow") entry.reason = "its account is never created";
  };
  const fails = { exitCode: 3, code: "delta_breach_not_judged" };
  const outcome = async (before: AssessmentSpec, after: AssessmentSpec) => {
    const { exitCode, envelope } = await compare(before, after, { failOnAddedBreach: true });
    return { exitCode, code: envelope.error?.code };
  };
  assert.deepEqual(await outcome(gap, { ...gap, claim: another }), fails, "another Gap");
  assert.deepEqual(await outcome({}, gap), fails, "judged before");
  assert.deepEqual(await outcome({ ...gap, stops: [80] }, { ...gap, stops: [80] }), fails, "the same runs stopped on both sides");
  assert.deepEqual(await outcome({ ...gap, missing: 1 }, { ...gap, missing: 1 }), fails, "the same run is missing on both sides");
  const unnamed: AssessmentSpec = {
    ...gap,
    breaks: { debt_below_collateral: [80] },
    unnamed: true,
    claim: (context) => {
      context.breaches = [];
      for (const entry of context.invariants) if (entry.id === "debt_below_collateral") entry.outcome = "held";
    }
  };
  assert.deepEqual(await outcome(unnamed, unnamed), fails, "a break neither side names");
});

test("page, comparison and exit status agree, over every pairing of a break, a stopped run, no Firing Check and an older Engine Output", async () => {
  const sides: AssessmentSpec[] = [];
  for (const breaks of [{}, { debt_below_max_borrow: [80] }] as Array<Record<string, number[]>>)
    for (const stops of [[], [80]])
      for (const unnamed of [false, true])
        for (const unfired of [[], ["debt_below_collateral"]]) sides.push({ breaks, stops, unnamed, unfired, values: [90, 80] });

  const cwd = await workspace();
  const delivered: Array<{ dir: string; spec: AssessmentSpec; complete: boolean }> = [];
  for (const [index, spec] of sides.entries()) {
    // One Workspace each: the gate of a rerun would ask for a Delta.
    const own = path.join(cwd, String(index));
    await mkdir(own);
    const dir = await deliver(own, "001", spec);
    const { exitCode, stdout } = await drive(own, (io) => runValidate(dir, { json: true, html: true }, io));
    assert.equal(exitCode, 0, `${JSON.stringify(spec)} ${stdout}`);
    const text = visible(await readFile(path.join(own, dir, "assessment.html"), "utf8"));
    const complete = spec.stops!.length + spec.unfired!.length === 0;
    const what = JSON.stringify(spec);
    if (!complete) assert.doesNotMatch(text, / No Breach /, what);
    if (spec.stops!.length > 0) assert.doesNotMatch(text, /Nothing broke at [^.]*80|held at all/, what);
    if (spec.unfired!.length > 0) assert.doesNotMatch(text, /Nothing broke/, what);
    if (complete && Object.keys(spec.breaks!).length === 0) assert.match(text, / No Breach 2 invariants held at all 2 tested values/, what);
    delivered.push({ dir: path.join(String(index), dir), spec, complete });
  }

  for (const before of delivered)
    for (const after of delivered) {
      if (before === after) continue;
      const what = `${JSON.stringify(before.spec)} then ${JSON.stringify(after.spec)}`;
      const options = { json: true, failOnAddedBreach: true, html: "compare.html" };
      const { exitCode, stdout } = await drive(cwd, (io) => runDelta(before.dir, after.dir, options, io));
      const { breaches } = JSON.parse(stdout).data;
      const html = await readFile(path.join(cwd, "compare.html"), "utf8");
      assert.equal(exitCode === 0, breaches.verdict === "clear", what);
      assert.equal(/<p class="state quiet">/.test(html), exitCode === 0, what);
      if (after.spec.stops!.length > 0) assert.equal(exitCode, 3, `a stopped run never passes: ${what}`);
      if (exitCode === 0 && !after.complete) assert.ok(breaches.summary.same_gap > 0, `only the same Gap may stay open: ${what}`);
      const [was, now] = [before, after].map((side) => Object.keys(side.spec.breaks!).length > 0);
      if (breaches.summary.fixed > 0) assert.ok(was && !now && after.spec.stops!.length === 0, what);
      if (breaches.summary.added > 0) assert.ok(now && !was && before.spec.stops!.length === 0, what);
    }
});

/** Run the command the way the CLI does, arguments and all. */
async function command(...args: string[]): Promise<Driven> {
  const before = process.exitCode;
  try {
    const driven = await drive(await workspace(), async (io) => {
      await createDeltaCommand(io).parseAsync(args, { from: "user" }).catch((error: unknown) => {
        if (!(error instanceof CommanderError)) throw error;
      });
      return Number(process.exitCode ?? 0);
    });
    return driven;
  } finally {
    process.exitCode = before;
  }
}

test("delta: a wrong argument exits 2, with the envelope under --json", async () => {
  for (const [args, message] of [
    [["001", "--json"], /missing required argument 'current-dir'/],
    [["001", "002", "--nope", "--json"], /unknown option '--nope'/],
    [["001", "002", "003", "--json"], /too many arguments/],
    [["001", "002", "--html", "--json"], /Expected a file name/]
  ] as Array<[string[], RegExp]>) {
    const { exitCode, stdout, stderr } = await command(...args);
    assert.equal(exitCode, 2, args.join(" "));
    const envelope = JSON.parse(stdout);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, "delta_arguments_invalid");
    assert.match(envelope.error.message, message);
    assert.match(envelope.error.next, /riptide delta <previous-dir> <current-dir>/);
    assert.equal(stderr, "");
  }
  const plain = await command("001");
  assert.equal(plain.exitCode, 2);
  assert.equal(plain.stdout, "");
  assert.match(plain.stderr, /^riptide delta: missing required argument[^\n]*\n {2}next: /);
});

test("delta: an engine_version that is not an exact version is refused, so no command can name another package", async () => {
  for (const version of ["npm:some-other-package@1.0.0", "latest", "^0.13.0", "0.13.0 && true", "0.13.0\n"]) {
    const cwd = await workspace();
    const previous = await deliver(cwd, "001");
    const current = await deliver(cwd, "002", {
      breaks: { debt_below_max_borrow: [80] },
      claim: (context) => {
        const breach = context.breaches[0]!;
        breach.replay_command = breach.replay_command.replace(/cli@\S+/, `cli@${version}`);
        context.engine_version = version;
      }
    });
    const { exitCode, stdout } = await drive(cwd, (io) => runDelta(previous, current, { json: true, html: "compare.html" }, io));
    assert.equal(exitCode, 1, version);
    assert.match(stdout, /engine_version.*must be an exact Engine version/);
    await assert.rejects(readFile(path.join(cwd, "compare.html")));
  }
});

test("delta: an Assessment that does not name invariants per value is compared, and never read as a fix it cannot show", async () => {
  const breaks = { debt_below_max_borrow: [90, 80] };
  const { exitCode, envelope } = await compare({ breaks, unnamed: true }, { breaks });
  assert.equal(exitCode, 0, JSON.stringify(envelope.error));
  assert.equal(envelope.data.breaches.summary.fixed, 0);
  assert.equal(envelope.data.breaches.summary.added, 0);
  assert.ok(changesOf(envelope).includes("unchanged debt_below_max_borrow 90"));
});

test("delta: an Assessment without the per-value record says to rerun it once with this Engine", async () => {
  const breaks = { debt_below_max_borrow: [90, 80] };
  const { cwd, exitCode, envelope } = await compare({ breaks, unnamed: true }, { breaks }, { failOnAddedBreach: true, html: "compare.html" });
  assert.equal(exitCode, 3);
  const repair = /\.riptide\/assessments\/001 does not record which invariant broke at each value: rerun its own commands once with this Engine, into a new directory, and compare with that/;
  assert.match(envelope.error.next, repair);
  const html = await readFile(path.join(cwd, "compare.html"), "utf8");
  assert.match(html, /<li>Assessment 001 does not record which invariant broke at each value\. Rerun its own commands once with this Engine/);

  const both = await compare({ breaks, unnamed: true }, { breaks, unnamed: true }, { failOnAddedBreach: true });
  assert.match(both.envelope.error.next, /001 and \S+002 do not record which .*: rerun their own commands/);
  const recorded = await compare({ breaks: { debt_below_max_borrow: [90] }, stops: [80] }, { breaks: { debt_below_max_borrow: [80] } }, { failOnAddedBreach: true });
  assert.doesNotMatch(recorded.envelope.error.next, /does not record/);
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

test("validate: a Delta recorded over another region says what differs and what to do", async () => {
  const cwd = await workspace();
  await deliver(cwd, "001");
  const delta = { previous: "001", metric_moves: [], gaps_opened: [], gaps_closed: [], new_instructions: [] };
  const dir = await deliver(cwd, "002", { flows: 40, claim: (context) => Object.assign(context, { delta }) });
  const { exitCode, stdout } = await drive(cwd, (io) => runValidate(dir, { json: true }, io));
  assert.equal(exitCode, 1);
  const problem = JSON.parse(stdout).data.problems.find((entry: any) => entry.code === "validate_delta_previous_mismatch");
  assert.match(problem.message, /against 001, but the two are not comparable: flows per run: 20, then 40/);
  assert.match(problem.next, /rerun what 001 ran .* or deliver \S+002 as the first Assessment of its region/);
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
