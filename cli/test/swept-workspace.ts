// A fixture Workspace whose sweep breaks named invariants at named values,
// taken through the real runners: `sim surface`, `assess`, then a composed
// Assessment the gate accepts. Not a `*.test.ts` file, so it runs nothing.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach } from "node:test";

import { loadAdapter } from "../src/adapter/resolve.js";
import { breachReplayCommand } from "../src/assess/context.js";
import { assessmentDigestOf, ingestAssessmentWorkspace, type AssessmentModel } from "../src/assess/model.js";
import { runAssess } from "../src/commands/assess.js";
import { runSimSurface } from "../src/commands/sim.js";
import type { CommandIO } from "../src/contract/index.js";
import { GENERATED_FROM_FILE, generationFingerprint, writeGeneratedFrom } from "../src/sim/generated-from.js";
import { canonicalJson, type JsonValue } from "../src/state-pack/json.js";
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
  /** Runs the sweep did not record at one value, which is the last one. */
  short?: number;
  /** Break at severity `error`, so the end-of-run check of every run that breaks returns an error too; the crate then names its adapter. */
  endErrors?: boolean;
  /** Invariants that break with an error, as under `endErrors`, and that no `invariant_fires` names. */
  unrecorded?: string[];
  /** Runs, by position, that recorded a value the sweep does not declare. */
  offGrid?: number[];
  /** An invariant the end-of-run check could not judge at any value but the first, which is the positive control. */
  unread?: string;
  /** Every invariant the runtime recorded the simulation declares; left out, it recorded none, as before runtimes did. */
  declared?: string[];
  /** The calls `sim generate` recorded that the adapter sends at any price; left out, the crate's record does not say. */
  anyPrice?: Array<{ instruction: string; action: string; args: string[]; personas: string[] }>;
  /** The instructions each run names as sent, in one successful transaction and one refused one, and who sent them; null records no sender. */
  sends?: (value: number, replica: number) => { ok: string[]; refused?: string[]; actor?: string | null };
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
  /** `assess` reads a surface Engine 0.13.0 wrote: it counts the runs that broke at each value and names no invariant. */
  surfacedBy013?: boolean;
  /** Change the Assessment Context before it is written, as an agent that got it wrong would. */
  claim?: (context: Context) => void;
}

/** The parts of an Assessment Context a test changes. */
export interface Context {
  engine_version: string;
  coverage: Record<"instructions" | "actors", { exercised: string[]; not_exercised: string[] }>;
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

const folders: string[] = [];

/** A folder of its own for the test that asks, removed when that test ends, passed or not. */
export async function workspace(): Promise<string> {
  const folder = await mkdtemp(path.join(os.tmpdir(), "riptide-swept-"));
  folders.push(folder);
  return folder;
}

afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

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
  if (spec.endErrors || spec.unread || spec.anyPrice) await nameAdapter(cwd, sim, spec.anyPrice);
  const iterations = values.flatMap((value, at) =>
    [0, 1].map((replica) => {
      const index = at * 2 + replica;
      const fires = Object.entries(spec.breaks ?? {}).flatMap(([invariant, where]) => (where.includes(value) && !(spec.breaksOnce && replica > 0) ? [invariant] : []));
      const recorded = fires.filter((invariant) => !spec.unrecorded?.includes(invariant));
      const stopped = replica === 1 && (spec.stops ?? []).includes(value);
      const endError = [
        ...(spec.endErrors ? fires.map((invariant) => `invariant \`${invariant}\` violated at tick 0`) : []),
        ...(spec.unread && at > 0 ? [`invariant \`${spec.unread}\` could not be judged at tick 0: position.debt is unknown; no account holds it`] : [])
      ].join("; ");
      return {
        iteration: index,
        seed: seedOf(index),
        status: stopped || endError ? "failed" : "passed",
        error: stopped ? "custom program error" : endError || null,
        first_failure: stopped ? { stage: "flow" } : endError ? { stage: "end" } : null,
        panic: false,
        parameters: { [AXIS]: (spec.offGrid ?? []).includes(index) ? value + 1 : value },
        metrics: { bad_debt: 0 },
        tx_outcomes: spec.sends ? sent(spec.sends(value, replica)) : [{ label: "borrow", ok: true }],
        ...(recorded.length > 0 ? { invariant_fires: recorded } : {}),
        ...(spec.stepChecked
          ? {
              step_checked_invariants: Object.keys(spec.breaks ?? {}),
              invariant_steps: fires.map((invariant) => ({ invariant, step: 0, outcome: "breached" }))
            }
          : {})
      };
    })
  );
  iterations.length -= spec.short ?? 0;
  await writeFile(
    path.join(run, "guided-sim-run.json"),
    JSON.stringify({
      schema_version: 1,
      status: "passed",
      base_seed: "52".repeat(32),
      retained_failing_seed: null,
      iterations_requested: values.length * 2 + (spec.missing ?? 0),
      flows_per_iteration: spec.flows ?? 20,
      programs: [
        {
          path: "../../target/program.so",
          program_id: spec.programId ?? PROGRAM,
          sha256: createHash("sha256").update(binary).digest("hex")
        }
      ],
      snapshots: [],
      ...(spec.declared ? { declared_invariants: spec.declared } : {}),
      iterations
    })
  );
  await proveRun(run, sim, { asWritten: true });
  const surfaced = await drive(cwd, (io) => runSimSurface(".riptide/sim/artifacts/sweep", { sim: ".riptide/sim", json: true }, io));
  assert.equal(surfaced.exitCode, 0, surfaced.stdout);
}

function sent({ ok, refused, actor = "borrower" }: ReturnType<NonNullable<SweepSpec["sends"]>>): object[] {
  const by = actor === null ? {} : { actor };
  return [
    { label: "borrow", ok: true, instructions: ok, ...by },
    ...(refused ? [{ label: "borrow", ok: false, error: "custom program error", instructions: refused, ...by }] : [])
  ];
}

/** Give the crate the example's adapter as the one it was generated from, so the invariants it checks are known. */
async function nameAdapter(cwd: string, sim: string, anyPrice?: SweepSpec["anyPrice"]): Promise<void> {
  const example = path.resolve(process.cwd(), "../programs/lending_pool");
  const adapterPath = path.join(cwd, ".riptide", "adapters", "lending-pool.toml");
  await mkdir(path.join(cwd, "target", "idl"), { recursive: true });
  await mkdir(path.dirname(adapterPath), { recursive: true });
  await cp(path.join(example, "idl", "lending_pool.json"), path.join(cwd, "target", "idl", "lending_pool.json"));
  await cp(path.join(example, ".riptide", "adapters", "lending-pool.toml"), adapterPath);
  const loaded = await loadAdapter(adapterPath, { cwd });
  assert.ok(loaded.ok);
  const { adapter } = loaded.value;
  await writeGeneratedFrom(sim, adapterPath, adapter, await generationFingerprint(adapter, adapterPath));
  if (anyPrice === undefined) return;
  const record = path.join(sim, GENERATED_FROM_FILE);
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, "utf8")), any_price: anyPrice }));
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
      iterations_requested: run.iterations.length,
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

/** Change `assessment.json` and give it, and `assessment.md`, the digest that matches: only what it says can give it away. */
export async function rewriteEngineOutput(dir: string, change: (facts: any) => object): Promise<void> {
  const [file, report] = [path.join(dir, "assessment.json"), path.join(dir, "assessment.md")];
  const { assessment_digest: before, ...facts } = JSON.parse(await readFile(file, "utf8"));
  const changed = change(facts) as Record<string, JsonValue>;
  const after = assessmentDigestOf(changed);
  await writeFile(file, canonicalJson({ ...changed, assessment_digest: after }));
  await writeFile(report, (await readFile(report, "utf8")).replaceAll(before, after));
}

/** Render and compose one Assessment into `.riptide/assessments/<name>`; returns its directory. */
export async function deliver(cwd: string, name: string, spec: AssessmentSpec = {}): Promise<string> {
  await surface(cwd, spec);
  if (spec.surfacedBy013) {
    const file = path.join(cwd, ".riptide", "campaign-summary.json");
    const { guided_sim_value_outcomes: _named, ...older } = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify(older, null, 2));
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
  if (spec.unnamed) await rewriteEngineOutput(path.join(cwd, dir), ({ value_outcomes: _named, tested: _tested, ...older }) => older);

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
