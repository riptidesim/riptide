import test from "node:test";
import assert from "node:assert/strict";

import { renderAssessmentHtml, markdownToHtml } from "../src/assess/render-html.js";
import { renderAssessmentMarkdown } from "../src/assess/render-markdown.js";
import { generateAssessmentNarrative } from "../src/assess/narrative.js";
import { buildCleanModel, loadFlagshipModel } from "./assess-fixture.js";

const OVERCLAIM = /guarantee|proven safe|certified|audit replacement|audit signoff|complete protocol safety/i;

async function flagshipHtml(): Promise<string> {
  const model = await loadFlagshipModel();
  const md = renderAssessmentMarkdown(model, generateAssessmentNarrative(model));
  return renderAssessmentHtml(md, model);
}

test("assess html: emits one self-contained document in light and dark", async () => {
  const html = await flagshipHtml();
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /prefers-color-scheme:dark/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
  assert.doesNotMatch(html, /<link|\b(?:src|href)="(?!#|data:)/);
  assert.match(html, /<h3 class="rt-h2">Executive summary<\/h3>/);
  assert.match(html, /<h3 class="rt-h2">Coverage &amp; Limits<\/h3>/);
  assert.match(html, /Flat or zero-failure entries mean no signal in this campaign, not safety\./);
});

test("assess html: opens on the result; only the PDF source has the cover", async () => {
  const model = await loadFlagshipModel();
  const md = renderAssessmentMarkdown(model, generateAssessmentNarrative(model));
  const html = renderAssessmentHtml(md, model);
  assert.match(html, /<h1>An invariant fired in 33 of 80 runs<\/h1>/);
  assert.equal(html.match(/<h1/g)?.length, 1);
  assert.doesNotMatch(html, /<section class="rt-cover">|data:image\/png/);

  const pdf = renderAssessmentHtml(md, model, { cover: true });
  assert.match(pdf, /<section class="rt-cover">/);
  assert.match(pdf, /src="data:image\/png;base64,[A-Za-z0-9+/]+=*" alt="">/);
  assert.match(pdf, /<dt>Date<\/dt><dd>2026-05-23<\/dd>/);
  assert.match(pdf, /<html lang="en" data-theme="dark">/);
  assert.match(pdf, /@page rt-cover-page\{margin:0;background:#070B11;\}/);
  assert.match(pdf, /<details open><summary>Everything the Engine recorded/);
});

test("assess html: renders the failure-rate heatmap visually from the model", async () => {
  const html = await flagshipHtml();
  assert.match(html, /<figure class="rt-heatmap">/);
  assert.match(html, /<table class="rt-hm-grid">/);
  // Axis labels: whale_share_bps rows (rank 1), shock_profile columns (rank 2).
  assert.match(html, /Rows: whale_share_bps \(rank 1\) · Columns: shock_profile \(rank 2\)/);
  // The flagship's worst cell is 100% → the most severe bucket must appear.
  assert.match(html, /rt-hm-b3/);
  // The visual grid replaces the markdown glyph heatmap rather than duplicating it.
  assert.doesNotMatch(html, /░|▒|▓|█/);
  assert.doesNotMatch(html, /Legend: <code class="rt-ic">░<\/code>/);
  // Per-cell failure-rate and run-count are shown.
  assert.match(html, /<span class="rt-hm-rate">/);
  assert.match(html, /<span class="rt-hm-n">n=/);
  // A legend rides along.
  assert.match(html, /rt-hm-legend/);
});

test("assess html: deterministic for a fixed model + markdown", async () => {
  const model = await loadFlagshipModel();
  const md = renderAssessmentMarkdown(model, generateAssessmentNarrative(model));
  assert.equal(renderAssessmentHtml(md, model), renderAssessmentHtml(md, model));
});

test("assess html: table command code keeps shell flags atomic while adding safe path breaks", () => {
  const html = markdownToHtml(
    [
      "| Command | Artifact |",
      "| --- | --- |",
      "| `riptide sim run .riptide/sim --iterations 50 --flows 80 --seed 20260522 --out .riptide/sim/artifacts/defunds-guided-main` | .riptide/sim/artifacts/defunds-guided-main/guided-sim-run.json |"
    ].join("\n")
  );

  assert.match(html, /\.riptide\/<wbr>sim/);
  assert.match(html, /defunds-<wbr>guided-<wbr>main/);
  assert.match(html, /<span class="rt-ic-flag">--iterations<\/span>/);
  assert.match(html, /<span class="rt-ic-flag">--flows<\/span>/);
  assert.match(html, /<span class="rt-ic-flag">--seed<\/span>/);
  assert.match(html, /<span class="rt-ic-flag">--out<\/span>/);
  assert.doesNotMatch(html, /-<wbr>-iterations|-<wbr>-flows|-<wbr>-seed|-<wbr>-out/);
});

test("assess html: reviewer checklist becomes checkbox list items", async () => {
  const html = await flagshipHtml();
  assert.match(html, /<li class="rt-check"><span class="rt-box">☐<\/span>/);
});

test("assess html: clean model surface still renders a visual heatmap", () => {
  const model = buildCleanModel();
  const md = renderAssessmentMarkdown(model, generateAssessmentNarrative(model));
  const html = renderAssessmentHtml(md, model);
  assert.match(html, /<figure class="rt-heatmap">/);
  // All-passing runs → the safe bucket.
  assert.match(html, /rt-hm-b0/);
});

test("assess html: avoids reproduction placeholders and is overclaim-grep clean outside the boundary", async () => {
  const html = await flagshipHtml();
  assert.doesNotMatch(html, /&lt;campaign\.toml&gt;|&lt;dir&gt;/);
  assert.match(html, /riptide assess tmp\/flagship-run\/campaign_40a5f239691a/);
  for (const line of html.split("\n")) {
    if (!OVERCLAIM.test(line)) continue;
    const allowed = /\bnot\b/i.test(line) || /Audit signoff,/.test(line);
    assert.ok(allowed, `overclaim phrase outside boundary wording: ${JSON.stringify(line)}`);
  }
});

test("assess html: markdownToHtml converts a small table and bold/inline-code", () => {
  const md = [
    "## Heading",
    "",
    "A **bold** word and `code`.",
    "",
    "| A | B |",
    "| --- | --- |",
    "| one | two |",
    ""
  ].join("\n");
  const html = markdownToHtml(md);
  assert.match(html, /<h2 class="rt-h2">Heading<\/h2>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<code class="rt-ic">code<\/code>/);
  assert.match(html, /<table class="rt-table">/);
  assert.match(html, /<th scope="col">A<\/th>/);
  assert.match(html, /<td>one<\/td>/);
});
