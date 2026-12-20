// Readiness levels follow the sim pipeline an agent runs: adapter, generated
// sim crate, risk surface, assessment. Each level is proven by the file that
// stage writes, and the next action is the command for the missing stage.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  READINESS_SCHEMA_VERSION,
  analyzeReadinessInspection,
  inspectAndAnalyzeReadiness,
  readinessReportToJson,
  renderReadinessMarkdown,
  type ReadinessReport,
} from "../src/readiness/index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const fixtureDir = path.join(repoRoot, "fixtures", "auto-genesis", "derivable");

async function repoAtStage(stage: "adapter" | "sim" | "surface" | "assessment"): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "riptide-readiness-stage-"));
  await writeFile(path.join(root, "Anchor.toml"), "[programs.localnet]\npool = \"11111111111111111111111111111111\"\n");
  await mkdir(path.join(root, "target", "idl"), { recursive: true });
  await writeFile(path.join(root, "target", "idl", "pool.json"), await readFile(path.join(fixtureDir, "program.json")));
  const adapter = (await readFile(path.join(fixtureDir, "adapter.toml"), "utf8"))
    .replace(/program_so = "([^"]+)"/, (_, rel: string) => `program_so = ${JSON.stringify(path.join(fixtureDir, rel))}`)
    .replace(/idl_path = "([^"]+)"/, (_, rel: string) => `idl_path = ${JSON.stringify(path.join(fixtureDir, rel))}`);
  await mkdir(path.join(root, ".riptide", "adapters"), { recursive: true });
  await writeFile(path.join(root, ".riptide", "adapters", "pool.toml"), adapter);
  if (stage === "adapter") return root;

  await mkdir(path.join(root, ".riptide", "sim", "src"), { recursive: true });
  await writeFile(path.join(root, ".riptide", "sim", "Riptide.toml"), "[sim]\n");
  await writeFile(path.join(root, ".riptide", "sim", "Cargo.toml"), "[package]\nname = \"pool-sim\"\n");
  await writeFile(path.join(root, ".riptide", "sim", "src", "flows.rs"), "");
  if (stage === "sim") return root;

  await mkdir(path.join(root, ".riptide", "runs", "sweep"), { recursive: true });
  await writeFile(path.join(root, ".riptide", "runs", "sweep", "risk-surface.json"), "{}");
  if (stage === "surface") return root;

  await mkdir(path.join(root, ".riptide", "assessments", "001"), { recursive: true });
  await writeFile(path.join(root, ".riptide", "assessments", "001", "assessment.json"), "{}");
  return root;
}

async function reportAt(stage: Parameters<typeof repoAtStage>[0]): Promise<{ report: ReadinessReport; text: string }> {
  const { report } = await inspectAndAnalyzeReadiness(await repoAtStage(stage));
  return { report, text: `${readinessReportToJson(report)}\n${renderReadinessMarkdown(report)}` };
}

const REMOVED_ENGINE_WORDS = /harness|scenario|run-collection|run collection|campaign|risk-slice|risk slice|E2E/i;

test("readiness reports the v2 schema", () => {
  assert.equal(READINESS_SCHEMA_VERSION, "readiness.v2");
});

test("a repo with only an adapter is told to generate the sim crate", async () => {
  const { report, text } = await reportAt("adapter");
  assert.equal(report.support.current, "L3");
  assert.equal(report.support.next, "L4");
  assert.deepEqual(report.support.missingEvidenceForNextLevel, ["sim_crate"]);
  assert.match(report.nextActions[0]!.action, /riptide sim generate --adapter \.riptide\/adapters\/pool\.toml --json/);
  assert.doesNotMatch(text, REMOVED_ENGINE_WORDS);
});

test("a generated sim crate is told to run the sweep and build the surface", async () => {
  const { report, text } = await reportAt("sim");
  assert.equal(report.support.current, "L4");
  assert.deepEqual(report.support.missingEvidenceForNextLevel, ["risk_surface"]);
  assert.match(report.nextActions[0]!.action, /riptide sim run \.riptide\/sim .*--out/);
  assert.match(report.nextActions[0]!.action, /riptide sim surface/);
  assert.ok(report.evidence.some((e) => e.key === "sim_crate" && e.present && e.paths.includes(".riptide/sim/Riptide.toml")));
  assert.doesNotMatch(text, REMOVED_ENGINE_WORDS);
});

test("a built risk surface is told to write the assessment", async () => {
  const { report, text } = await reportAt("surface");
  assert.equal(report.support.current, "L5");
  assert.deepEqual(report.support.missingEvidenceForNextLevel, ["assessment"]);
  assert.match(report.nextActions[0]!.action, /riptide assess \.riptide\/runs\/sweep/);
  assert.doesNotMatch(text, REMOVED_ENGINE_WORDS);
});

test("an assessment completes the pipeline", async () => {
  const { report, text } = await reportAt("assessment");
  assert.equal(report.support.current, "L6");
  assert.equal(report.support.next, null);
  assert.equal(report.support.status, "ready");
  assert.deepEqual(report.support.missingEvidenceForNextLevel, []);
  assert.ok(report.evidence.some((e) => e.key === "assessment" && e.paths.includes(".riptide/assessments/001/assessment.json")));
  assert.ok(report.boundaries.some((b) => /exists, not that it is current/.test(b.description)));
  assert.doesNotMatch(text, REMOVED_ENGINE_WORDS);
});

test("an adapter with a family class but no invariants of its own names the Floor Invariants it still gets", async () => {
  const { inspection } = await inspectAndAnalyzeReadiness(await repoAtStage("adapter"));
  const adapter = inspection.riptide.adapters[0]!;
  adapter.semanticClass = "amm.v1";
  adapter.semanticClassSupported = true;
  adapter.expressionInvariants = [];
  const report = analyzeReadinessInspection(inspection);
  const reason = report.support.partialReasons.find((r) => r.code === "semantic-mapping-without-expression-invariants");
  assert.match(reason!.message, /only the family's Floor Invariants \(constant_product_positive\)/);
});

test("the next pipeline stage comes before advice about the adapter's invariants", async () => {
  const { inspection } = await inspectAndAnalyzeReadiness(await repoAtStage("adapter"));
  const adapter = inspection.riptide.adapters[0]!;
  adapter.semanticClass = "amm.v1";
  adapter.semanticClassSupported = true;
  adapter.expressionInvariants = [];
  const report = analyzeReadinessInspection(inspection);
  assert.match(report.nextActions[0]!.action, /riptide sim generate/);
  assert.ok(report.nextActions.some((action) => action.layer === "invariants"));
});
