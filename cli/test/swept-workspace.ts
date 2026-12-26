// A fixture Workspace whose sweep breaks named invariants at named values,
// taken through the real runners: `sim surface`, `assess`, then a composed
// Assessment the gate accepts. Not a `*.test.ts` file, so it runs nothing.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { breachReplayCommand } from "../src/assess/context.js";
import { ingestAssessmentWorkspace, type AssessmentModel } from "../src/assess/model.js";
import { runAssess } from "../src/commands/assess.js";
import { runSimSurface } from "../src/commands/sim.js";
import type { CommandIO } from "../src/contract/index.js";
import { cliPackageVersion } from "../src/version.js";
import { proveRun } from "./proven-run.js";

export const AXIS = "oracle_price";
export const VALUES = [100, 90, 80];
export const FLOOR = ["debt_below_collateral", "debt_below_max_borrow"];
export const PROGRAM = "DxrDVm7riW5X6qfzTjf7fbTPiRZDobbFoFit7SYSsp7";

export interface SweepSpec {
  /** Invariant to the values it breaks at, in every run there. */
  breaks?: Record<string, number[]>;
  /** Break in the first run at each value only. */
  breaksOnce?: boolean;
  /** Values whose second run stops with an error. */
  stops?: number[];
  values?: number[];
  /** Runs the sweep planned and did not record. */
  missing?: number;
  flows?: number;
  /** Judge every invariant that breaks after each flow step too. */
  stepChecked?: boolean;
  programId?: string;
  binary?: string;
}

export interface AssessmentSpec extends SweepSpec {
  /** Invariants beside the Floor ones. */
  extra?: string[];
  /** Invariants whose Firing Check did not fire. */
  unfired?: string[];
  protocolName?: string;
  gap?: { subject: string; reason: string; unblock: string };
  trace?: string;
  /** The surface came from an Engine that did not record which invariant broke at which value. */
  unnamed?: boolean;
  /** Change the Assessment Context before it is written, as an agent that got it wrong would. */
  claim?: (context: Context) => void;
}

/** The parts of an Assessment Context a test changes. */
export interface Context {
  engine_version: string;
  gaps: Array<{ subject: string; reason: string; unblock: string }>;
  invariants: Array<{ id: string; provenance: string; firing_check: string; outcome: string }>;
  breaches: Array<{ invariant_id: string; seed: string; coordinate?: Record<string, number>; replay_command: string; causal_trace: string }>;
}

export interface Driven {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function drive(cwd: string, run: (io: Required<CommandIO>) => Promise<number>): Promise<Driven> {
  let stdout = "";
  let stderr = "";
  const exitCode = await run({
    cwd,
    stdoutWrite: (chunk) => {
      stdout += chunk;
    },
    stderrWrite: (chunk) => {
      stderr += chunk;
    }
  });
  return { exitCode, stdout, stderr };
}

export async function workspace(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "riptide-swept-"));
}

const seedOf = (index: number) => (index + 1).toString(16).padStart(64, "0");

async function surface(cwd: string, spec: SweepSpec): Promise<void> {
  const sim = path.join(cwd, ".riptide", "sim");
  const run = path.join(sim, "artifacts", "sweep");
  await mkdir(run, { recursive: true });
  await mkdir(path.join(cwd, "target"), { recursive: true });
  const binary = spec.binary ?? "program v1";
  await writeFile(path.join(cwd, "target", "program.so"), binary);
  const values = spec.values ?? VALUES;
  await writeFile(
    path.join(sim, "Riptide.toml"),
    [
      "[sim.sweep]",
      `name = "${AXIS}"`,
      `values = [${values.join(", ")}]`,
      "seeds_per_value = 2",
      "[sim.cartography]",
      'class = "lending.v1"',
      'risk_objective = "solvency"',
      "[sim.positive_control]",
      `parameter = "${AXIS}"`,
      `value = ${values[0]}`,
      "[sim.lifecycle]",
      'required_flows = ["borrow"]',
      ""
    ].join("\n")
  );
  const { createHash } = await import("node:crypto");
  const iterations = values.flatMap((value, at) =>
    [0, 1].map((replica) => {
      const index = at * 2 + replica;
      const fires = Object.entries(spec.breaks ?? {}).flatMap(([invariant, where]) => (where.includes(value) && !(spec.breaksOnce && replica > 0) ? [invariant] : []));
      const stopped = replica === 1 && (spec.stops ?? []).includes(value);
      return {
        iteration: index,
        seed: seedOf(index),
        status: stopped ? "failed" : "passed",
        error: stopped ? "custom program error" : null,
        panic: false,
        parameters: { [AXIS]: value },
        metrics: { bad_debt: 0 },
        tx_outcomes: [{ label: "borrow", ok: true }],
        ...(fires.length > 0 ? { invariant_fires: fires } : {}),
        ...(spec.stepChecked
          ? {
              step_checked_invariants: Object.keys(spec.breaks ?? {}),
              invariant_steps: fires.map((invariant) => ({ invariant, step: 0, outcome: "breached" }))
            }
          : {})
      };
    })
  );
  await writeFile(
    path.join(run, "guided-sim-run.json"),
    JSON.stringify({
      schema_version: 1,
      status: "passed",
      base_seed: "52".repeat(32),
      retained_failing_seed: null,
      iterations_requested: iterations.length + (spec.missing ?? 0),
      flows_per_iteration: spec.flows ?? 20,
      programs: [
        {
          path: "../../target/program.so",
          program_id: spec.programId ?? PROGRAM,
          sha256: createHash("sha256").update(binary).digest("hex")
        }
      ],
      snapshots: [],
      iterations
    })
  );
  await proveRun(run, sim, { asWritten: true });
  const surfaced = await drive(cwd, (io) => runSimSurface(".riptide/sim/artifacts/sweep", { sim: ".riptide/sim", json: true }, io));
  assert.equal(surfaced.exitCode, 0, surfaced.stdout);
}

/** The Engine Output of a run with no sweep; `iterations` and `totals` fill in what they leave out. */
export async function singleRunModel(
  cwd: string,
  run: { iterations: object[]; totals?: object } & Record<string, unknown>
): Promise<AssessmentModel> {
  const root = path.join(cwd, "single");
  await mkdir(path.join(root, "sim", "artifacts", "main"), { recursive: true });
  await writeFile(
    path.join(root, "sim", "artifacts", "main", "guided-sim-run.json"),
    JSON.stringify({
      status: "passed",
      base_seed: "1337",
      flows_per_iteration: 1,
      ...run,
      totals: {
        iterations: run.iterations.length,
        flows: run.iterations.length,
        tx_success: run.iterations.length,
        expected_errors: 0,
        unexpected_errors: 0,
        errors: 0,
        panics: 0,
        ...run.totals
      },
      iterations: run.iterations.map((iteration, index) => ({ iteration: index, seed: seedOf(index), status: "passed", ...iteration }))
    })
  );
  return ingestAssessmentWorkspace({ campaignRoot: root });
}

/** Render and compose one Assessment into `.riptide/assessments/<name>`; returns its directory. */
export async function deliver(cwd: string, name: string, spec: AssessmentSpec = {}): Promise<string> {
  await surface(cwd, spec);
  if (spec.unnamed) {
    const file = path.join(cwd, ".riptide", "campaign-summary.json");
    const { guided_sim_value_outcomes: _named, ...older } = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify(older));
  }
  const dir = `.riptide/assessments/${name}`;
  const engine = cliPackageVersion();
  const input = path.join(cwd, "input.json");
  await writeFile(
    input,
    JSON.stringify({
      protocol: { name: spec.protocolName ?? "lending_pool" },
      reproductionCommands: [`npx --yes @riptidesim/cli@${engine} assess .riptide --json --out ${dir}`]
    })
  );
  const rendered = await drive(cwd, (io) => runAssess(".riptide", { json: true, out: dir, input }, io));
  assert.equal(rendered.exitCode, 0, rendered.stdout);

  const breaks = Object.entries(spec.breaks ?? {});
  const firstSeed = (value: number) => seedOf((spec.values ?? VALUES).indexOf(value) * 2);
  const gap = spec.gap ?? { subject: "donate", reason: "left out", unblock: "/riptide-assess focus on donate" };
  const context = {
    schema_version: "assessment-context.v1",
    skill_version: engine,
    engine_version: engine,
    depth: "default",
    family: "lending",
    scope_declaration: [{ assumption: "one liquidator acts", reason: "keeps cause clear", override: "/riptide-assess two liquidators" }],
    coverage: {
      instructions: { exercised: ["borrow"], not_exercised: [] },
      actors: { exercised: ["borrower"], not_exercised: [] }
    },
    gaps: [gap, ...(spec.unfired ?? []).map((subject) => ({ subject, reason: "its Firing Check did not fire", unblock: "seed the field" }))],
    invariants: [...FLOOR, ...(spec.extra ?? [])].map((id) => ({
      id,
      provenance: FLOOR.includes(id) ? "floor" : "agent",
      firing_check: spec.unfired?.includes(id) ? "did-not-fire" : "fired",
      outcome: spec.unfired?.includes(id) ? "gap" : breaks.some(([broke]) => broke === id) ? "breached" : "held"
    })),
    breaches: breaks.map(([invariant_id, where]) => ({
      invariant_id,
      seed: firstSeed(where[0]!),
      coordinate: { [AXIS]: where[0]! },
      replay_command: breachReplayCommand(engine, firstSeed(where[0]!), { [AXIS]: where[0]! }, spec.flows ?? 20),
      causal_trace: spec.trace ?? "At **T0** the price fell; `borrow` had landed before it."
    }))
  };
  spec.claim?.(context);
  await writeFile(path.join(cwd, dir, "assessment-context.json"), JSON.stringify(context, null, 2));

  const engineMarkdown = await readFile(path.join(cwd, dir, "assessment.md"), "utf8");
  const { assessment_digest } = JSON.parse(await readFile(path.join(cwd, dir, "assessment.json"), "utf8")) as { assessment_digest: string };
  await writeFile(
    path.join(cwd, dir, "assessment.md"),
    [
      "## Scope Declaration\n\nDepth: default",
      "## Coverage\n\nborrow",
      `## Gaps\n\n${context.gaps.map((entry) => `- ${entry.subject}`).join("\n")}`,
      `## Invariants\n\n${context.invariants.map((entry) => `- ${entry.id}`).join("\n")}`,
      ...(context.breaches.length > 0
        ? [`## Breaches\n\n${context.breaches.map((entry) => `\`${entry.replay_command}\``).join("\n")}`]
        : []),
      `## Engine Output\n\n${assessment_digest}\n\n${engineMarkdown}`
    ].join("\n\n")
  );
  return dir;
}
