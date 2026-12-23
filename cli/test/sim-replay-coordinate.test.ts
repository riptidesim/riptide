// A sweep iteration is a seed *and* a coordinate. `sim debug` replays one
// only when it is given both, and every replay command the Engine prints for
// a sweep names the coordinate, so a Breach's replay reproduces the Breach.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { CommandIO } from "../src/contract/index.js";
import { runSimDebug, runSimRun } from "../src/commands/sim.js";

interface Envelope {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; next: string };
}

async function drive(cwd: string, run: (io: Required<CommandIO>) => Promise<number>) {
  let stdout = "";
  const exitCode = await run({
    cwd,
    stdoutWrite: (chunk) => {
      stdout += chunk;
    },
    stderrWrite: () => {}
  });
  return { exitCode, envelope: JSON.parse(stdout) as Envelope };
}

/** Echoes the runner arguments it was given as a log line. */
const ECHO_ARGS_MAIN = [
  "fn main() {",
  "    let args: Vec<String> = std::env::args().skip(1).collect();",
  '    eprintln!("riptide sim iteration=0 seed=ab");',
  '    eprintln!("runner-args {}", args.join(" "));',
  "}",
  ""
].join("\n");

/** Fails its fourth iteration, the way the runner reports a sweep failure. */
const SWEEP_FAILING_MAIN = [
  "fn main() {",
  '    eprintln!("riptide sim iteration=3 seed=ab13");',
  '    eprintln!("riptide sim failure iteration=3 seed=ab13 at donation_multiple=10");',
  '    eprintln!("riptide sim: invariant solvency failed");',
  "    std::process::exit(1);",
  "}",
  ""
].join("\n");

async function sweepCrate(main: string): Promise<string> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "riptide-replay-coordinate-"));
  const dir = path.join(cwd, ".riptide", "sim");
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(
    path.join(dir, "Cargo.toml"),
    '[package]\nname = "stand-in-sim"\nversion = "0.0.0"\nedition = "2021"\n\n[workspace]\n',
    "utf8"
  );
  await writeFile(path.join(dir, "src", "main.rs"), main, "utf8");
  await writeFile(
    path.join(dir, "Riptide.toml"),
    '[sim.sweep]\nname = "donation_multiple"\nvalues = [0, 1, 10]\nseeds_per_value = 2\n',
    "utf8"
  );
  return cwd;
}

test("sim debug on a sweep without --at refuses, naming the axis to pin", async () => {
  const cwd = await sweepCrate(ECHO_ARGS_MAIN);
  const { exitCode, envelope } = await drive(cwd, (io) =>
    runSimDebug(".riptide/sim", { seed: "ab", json: true }, io)
  );
  assert.equal(envelope.ok, false);
  assert.equal(exitCode, 2);
  assert.equal(envelope.error?.code, "sim_debug_coordinate_required");
  assert.match(envelope.error!.next, /--at donation_multiple=<value>/);
});

test("sim debug --at replays the seed at that coordinate", async () => {
  const cwd = await sweepCrate(ECHO_ARGS_MAIN);
  const { envelope } = await drive(cwd, (io) =>
    runSimDebug(".riptide/sim", { seed: "ab", at: ["donation_multiple=10"], json: true }, io)
  );
  assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
  const echoed = (envelope.data!.log as string[]).find((line) => line.startsWith("runner-args "));
  assert.ok(echoed, JSON.stringify(envelope.data!.log));
  assert.match(echoed, /--seed ab/);
  assert.match(echoed, /--sweep donation_multiple=10 --seeds-per-value 1/);
});

/** Replays a breaching iteration: it passes, but records metrics and a fire. */
const BREACHING_MAIN = [
  "fn main() {",
  '    eprintln!("riptide sim iteration=0 seed=ab");',
  '    eprintln!("tx label=donate ok=true");',
  '    eprintln!("riptide sim parameter donation_multiple=10");',
  '    eprintln!("riptide sim metric victim_loss_bps=90.5");',
  '    eprintln!("riptide sim invariant_fire victim_rounding_loss_below_10_bps");',
  '    eprintln!("riptide sim invariant_step victim_rounding_loss_below_10_bps step=2 breached");',
  '    eprintln!("riptide sim invariant_step victim_rounding_loss_below_10_bps step=3 held after=OracleService");',
  "}",
  ""
].join("\n");

test("sim debug reports the replayed iteration's parameters, metrics and invariant fires", async () => {
  const cwd = await sweepCrate(BREACHING_MAIN);
  const { envelope } = await drive(cwd, (io) =>
    runSimDebug(".riptide/sim", { seed: "ab", at: ["donation_multiple=10"], json: true }, io)
  );
  assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
  assert.equal(envelope.data!.status, "breached");
  assert.deepEqual(envelope.data!.parameters, { donation_multiple: 10 });
  assert.deepEqual(envelope.data!.metrics, { victim_loss_bps: 90.5 });
  assert.deepEqual(envelope.data!.invariant_fires, ["victim_rounding_loss_below_10_bps"]);
  // Broken after step 2's flow, repaired by a service in step 3: the replay says when and what.
  assert.deepEqual(envelope.data!.invariant_steps, [
    { invariant: "victim_rounding_loss_below_10_bps", step: 2, outcome: "breached" },
    { invariant: "victim_rounding_loss_below_10_bps", step: 3, outcome: "held", service: "OracleService" }
  ]);
});

/** A sweep whose iterations error (not invariant fires): the runner keeps going and exits 0. */
function erroringSweepMain(failing: number[]): string {
  const body = [0, 1].flatMap((iteration) => {
    const seed = `ab${iteration}`;
    const value = iteration === 0 ? 0 : 10;
    const lines = [`    eprintln!("riptide sim iteration=${iteration} seed=${seed}");`];
    if (failing.includes(iteration)) {
      lines.push(
        `    eprintln!("riptide sim failure iteration=${iteration} seed=${seed} at donation_multiple=${value}");`,
        `    eprintln!("riptide sim iteration_error init failed: airdrop exceeds admin balance");`
      );
    }
    return lines;
  });
  return ["fn main() {", ...body, "}", ""].join("\n");
}

test("sim run on a sweep where no iteration completed is a failure naming the first error", async () => {
  const cwd = await sweepCrate(erroringSweepMain([0, 1]));
  const { exitCode, envelope } = await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io));
  assert.equal(envelope.ok, false);
  assert.equal(exitCode, 1);
  assert.equal(envelope.error?.code, "sim_run_no_iteration_completed");
  assert.match(envelope.error!.message, /all 2 iterations errored.*airdrop exceeds admin balance/);
  assert.match(envelope.error!.next, /riptide sim debug \.riptide\/sim --seed ab0 --at donation_multiple=0 --json/);
});

/** Writes its run document to --out, or, given none, to the [sim.metrics] file, as the runner does. */
function documentWritingMain(main: string): string {
  return main.replace(
    "fn main() {",
    'fn main() {\n    let argv: Vec<String> = std::env::args().collect();\n' +
      '    let file = match argv.iter().position(|a| a == "--out") {\n' +
      '        Some(i) => std::path::Path::new(&argv[i + 1]).join("guided-sim-run.json"),\n' +
      '        None => std::path::PathBuf::from("artifacts/run.json"),\n' +
      "    };\n" +
      "    std::fs::create_dir_all(file.parent().unwrap()).unwrap();\n" +
      '    std::fs::write(&file, "{\\"iterations\\":[]}").unwrap();'
  );
}

test("a failed run without --out still reports why its document was not kept", async () => {
  const cwd = await sweepCrate(documentWritingMain(erroringSweepMain([0, 1])));
  const manifest = path.join(cwd, ".riptide", "sim", "Riptide.toml");
  await mkdir(path.join(cwd, ".riptide", "sim", "artifacts"), { recursive: true });
  await writeFile(manifest, `${await readFile(manifest, "utf8")}\n[sim.metrics]\nenabled = true\nfilename = "artifacts"\n`);
  const { envelope } = await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io));
  assert.equal(envelope.error?.code, "sim_run_no_iteration_completed");
  assert.match(((envelope.data as { warnings: string[] }).warnings)[0]!, /could not be kept at .*artifacts/);
});

test("a sim debug replay never writes the [sim.metrics] file a run keeps", async () => {
  const cwd = await sweepCrate(documentWritingMain(ECHO_ARGS_MAIN));
  const manifest = path.join(cwd, ".riptide", "sim", "Riptide.toml");
  await writeFile(manifest, `${await readFile(manifest, "utf8")}\n[sim.metrics]\nenabled = true\nfilename = "artifacts/run.json"\n`);
  await drive(cwd, (io) => runSimDebug(".riptide/sim", { seed: "ab", at: ["donation_multiple=1"], json: true }, io));
  assert.equal(existsSync(path.join(cwd, ".riptide", "sim", "artifacts", "run.json")), false);
  assert.deepEqual(await readdir(path.join(cwd, ".riptide", "sim", "target")).then((names) => names.filter((name) => name.startsWith("riptide-run-"))), []);
});

test("a run whose every iteration errored records no provenance, so sim surface will not build on it", async () => {
  // The runner writes its run artifact even then: only provenance says the run is evidence.
  const main = erroringSweepMain([0, 1]).replace(
    "fn main() {",
    'fn main() {\n    std::fs::create_dir_all("artifacts/sweep").unwrap();\n    std::fs::write("artifacts/sweep/guided-sim-run.json", "{}").unwrap();'
  );
  const cwd = await sweepCrate(main);
  const { envelope } = await drive(cwd, (io) =>
    runSimRun(".riptide/sim", { out: ".riptide/sim/artifacts/sweep", json: true }, io)
  );
  assert.equal(envelope.error?.code, "sim_run_no_iteration_completed");
  await access(path.join(cwd, ".riptide", "sim", "artifacts", "sweep", "guided-sim-run.json"));
  await assert.rejects(access(path.join(cwd, ".riptide", "sim", "artifacts", "sweep", "run-provenance.json")));
});

test("sim run without --json exits 1 when no sweep iteration completed, and shows the replay", async () => {
  const cwd = await sweepCrate(erroringSweepMain([0, 1]));
  let stderr = "";
  const exitCode = await runSimRun(".riptide/sim", {}, {
    cwd,
    stdoutWrite: () => {},
    stderrWrite: (chunk) => {
      stderr += chunk;
    }
  });
  assert.equal(exitCode, 1);
  assert.match(stderr, /all 2 iterations errored/);
  assert.match(stderr, /replay: riptide sim debug \.riptide\/sim --seed ab0 --at donation_multiple=0 --json/);
});

test("a sweep whose every iteration broke an Error invariant is evidence, not a run with no completed iteration", async () => {
  // The runner reports an Error-severity breach as an iteration failure; the
  // run artifact records the fire, so the breach is what the run found.
  const fires = JSON.stringify({
    iterations: [0, 1].map((iteration) => ({ iteration, seed: `ab${iteration}`, status: "failed", invariant_fires: ["solvent"] }))
  });
  const main = erroringSweepMain([0, 1])
    .replace(
      "fn main() {",
      'fn main() {\n    std::fs::create_dir_all("artifacts/sweep").unwrap();\n    std::fs::write("artifacts/sweep/guided-sim-run.json", ' +
        JSON.stringify(fires) +
        ").unwrap();"
    )
    .replaceAll("init failed: airdrop exceeds admin balance", "invariant `solvent` violated at tick 0");
  const cwd = await sweepCrate(main);
  const { envelope } = await drive(cwd, (io) =>
    runSimRun(".riptide/sim", { out: ".riptide/sim/artifacts/sweep", json: true }, io)
  );
  assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
  assert.deepEqual(envelope.data!.errored_iterations, []);
});

test("a sweep run without --out still counts an invariant breach as evidence", async () => {
  // Without --out the run document goes to a temporary folder; the breaches are read from it.
  const fires = JSON.stringify({
    iterations: [0, 1].map((iteration) => ({ iteration, seed: `ab${iteration}`, status: "failed", invariant_fires: ["solvent"] }))
  });
  const main = erroringSweepMain([0, 1])
    .replace(
      "fn main() {",
      'fn main() {\n    let argv: Vec<String> = std::env::args().collect();\n' +
        '    let out = argv.iter().position(|a| a == "--out").map(|i| argv[i + 1].clone()).expect("--out");\n' +
        '    std::fs::create_dir_all(&out).unwrap();\n' +
        '    std::fs::write(std::path::Path::new(&out).join("guided-sim-run.json"), ' +
        JSON.stringify(fires) +
        ").unwrap();"
    )
    .replaceAll("init failed: airdrop exceeds admin balance", "invariant `solvent` violated at tick 0");
  const cwd = await sweepCrate(main);
  const { envelope } = await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io));
  assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
  assert.deepEqual(envelope.data!.errored_iterations, []);
  assert.equal(envelope.data!.out, null, "the temporary folder is not reported");
  assert.equal((envelope.data!.run as { artifact: unknown } | null)?.artifact ?? null, null, "nor the run document in it");
  assert.deepEqual(await readdir(path.join(cwd, ".riptide", "sim", "target")).then((names) => names.filter((name) => name.startsWith("riptide-run-"))), []);

  // A manifest naming a metrics file keeps the document there, as the runner would.
  const manifest = path.join(cwd, ".riptide", "sim", "Riptide.toml");
  await writeFile(manifest, `${await readFile(manifest, "utf8")}\n[sim.metrics]\nenabled = true\nfilename = "artifacts/run.json"\n`);
  const kept = await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io));
  const metricsFile = path.join(cwd, ".riptide", "sim", "artifacts", "run.json");
  assert.equal((kept.envelope.data!.run as { artifact: unknown }).artifact, metricsFile);
  assert.deepEqual(JSON.parse(await readFile(metricsFile, "utf8")), JSON.parse(fires));
  assert.deepEqual(kept.envelope.data!.warnings, []);

  // A file name that is a folder: the run is still reported, with a warning, and nothing is kept.
  await writeFile(manifest, (await readFile(manifest, "utf8")).replace('filename = "artifacts/run.json"', 'filename = "artifacts"'));
  const folder = await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io));
  assert.equal(folder.envelope.ok, true, JSON.stringify(folder.envelope.error));
  assert.equal((folder.envelope.data!.run as { artifact: unknown }).artifact, null);
  assert.match((folder.envelope.data!.warnings as string[])[0]!, /could not be kept at .*artifacts \(\[sim\.metrics\] filename\)/);

  // Another run's evidence folder is not written into.
  const evidence = path.join(cwd, ".riptide", "sim", "artifacts", "smoke");
  await mkdir(evidence, { recursive: true });
  await writeFile(path.join(evidence, "run-provenance.json"), "{}");
  await writeFile(path.join(evidence, "guided-sim-run.json"), "{\"theirs\":true}");
  await writeFile(manifest, (await readFile(manifest, "utf8")).replace('filename = "artifacts"', 'filename = "artifacts/smoke/guided-sim-run.json"'));
  const theirs = await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io));
  assert.match((theirs.envelope.data!.warnings as string[])[0]!, /holds another run's evidence \(run-provenance\.json\)/);
  assert.equal(await readFile(path.join(evidence, "guided-sim-run.json"), "utf8"), "{\"theirs\":true}");
});

test("sim run on a sweep lists the iterations that errored", async () => {
  const cwd = await sweepCrate(erroringSweepMain([1]));
  const { envelope } = await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io));
  assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
  assert.deepEqual(envelope.data!.errored_iterations, [
    {
      iteration: 1,
      seed: "ab1",
      coordinate: { donation_multiple: 10 },
      error: "init failed: airdrop exceeds admin balance",
      replay: "riptide sim debug .riptide/sim --seed ab1 --at donation_multiple=10 --json"
    }
  ]);
});

test("sim debug --at rejects an axis the sweep does not declare", async () => {
  const cwd = await sweepCrate(ECHO_ARGS_MAIN);
  const { envelope } = await drive(cwd, (io) =>
    runSimDebug(".riptide/sim", { seed: "ab", at: ["price_drop_bps=10"], json: true }, io)
  );
  assert.equal(envelope.error?.code, "sim_debug_coordinate_invalid");
  assert.match(envelope.error!.message, /price_drop_bps/);
});

test("sim run on a sweep names the failing coordinate in the replay command", async () => {
  const cwd = await sweepCrate(SWEEP_FAILING_MAIN);
  const { envelope } = await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io));
  assert.equal(envelope.error?.code, "sim_run_failed");
  assert.match(
    envelope.error!.next,
    /riptide sim debug \.riptide\/sim --seed ab13 --at donation_multiple=10 --json/
  );
  assert.deepEqual(envelope.data!.failing_coordinate, { donation_multiple: 10 });
});

/** Replays an iteration whose log heads each run of transactions with its tick. */
const TICKED_MAIN = [
  "fn main() {",
  '    eprintln!("riptide sim iteration=0 seed=ab");',
  '    eprintln!("riptide sim tick init");',
  '    eprintln!("tx label=create_amm ok=true signature=s1 compute_units=10");',
  '    eprintln!("riptide sim tick 0 flow=attack");',
  '    eprintln!("tx label=donate ok=true signature=s2 compute_units=10");',
  '    eprintln!("tx label=deposit_liquidity ok=false signature=s3 compute_units=10 actor=lp");',
  '    eprintln!("  error=custom program error: 0x1772");',
  '    eprintln!("  error_name=DepositTooSmall");',
  '    eprintln!("  Program log: DepositTooSmall");',
  '    eprintln!("riptide sim tick after 0");',
  '    eprintln!("tx label=oracle_update ok=true signature=s4 compute_units=10");',
  '    eprintln!("riptide sim tick end");',
  '    eprintln!("tx label=snapshot ok=true signature=s5 compute_units=10");',
  '    eprintln!("riptide sim flow_metrics 0 reserve_a=1.5 reserve_b=40");',
  '    eprintln!("riptide sim parameter donation_multiple=10");',
  "}",
  ""
].join("\n");

test("sim debug returns each tick's transactions, so a Causal Trace can cite ticks", async () => {
  const cwd = await sweepCrate(TICKED_MAIN);
  const { envelope } = await drive(cwd, (io) =>
    runSimDebug(".riptide/sim", { seed: "ab", at: ["donation_multiple=10"], json: true }, io)
  );
  assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
  assert.deepEqual(envelope.data!.ticks, [
    { phase: "init", tick: null, flow: null, transactions: [{ label: "create_amm", ok: true, error: null }] },
    {
      phase: "flow",
      tick: 0,
      flow: "attack",
      transactions: [
        { label: "donate", ok: true, error: null },
        {
          label: "deposit_liquidity",
          ok: false,
          error: "custom program error: 0x1772",
          actor: "lp",
          error_name: "DepositTooSmall"
        }
      ],
      metrics_after: { reserve_a: 1.5, reserve_b: 40 }
    },
    { phase: "between", tick: 0, flow: null, transactions: [{ label: "oracle_update", ok: true, error: null }] },
    { phase: "end", tick: null, flow: null, transactions: [{ label: "snapshot", ok: true, error: null }] }
  ]);
});

test("every replay the Engine prints runs as many flows as the run did", async () => {
  const errored = await sweepCrate(erroringSweepMain([1]));
  const run = await drive(errored, (io) => runSimRun(".riptide/sim", { flows: "20", json: true }, io));
  const [iteration] = run.envelope.data!.errored_iterations as Array<{ replay: string }>;
  assert.equal(iteration!.replay, "riptide sim debug .riptide/sim --seed ab1 --at donation_multiple=10 --flows 20 --json");

  const failing = await sweepCrate(SWEEP_FAILING_MAIN);
  const failed = await drive(failing, (io) => runSimRun(".riptide/sim", { flows: "20", json: true }, io));
  assert.match(failed.envelope.error!.next, /--seed ab13 --at donation_multiple=10 --flows 20 --json/);

  const single = await drive(errored, (io) => runSimRun(".riptide/sim", { flows: "1", json: true }, io));
  const [one] = single.envelope.data!.errored_iterations as Array<{ replay: string }>;
  assert.doesNotMatch(one!.replay, /--flows/);
});

test("sim debug --flows replays that many flows of the iteration", async () => {
  const cwd = await sweepCrate(ECHO_ARGS_MAIN);
  const { envelope } = await drive(cwd, (io) =>
    runSimDebug(".riptide/sim", { seed: "ab", at: ["donation_multiple=10"], flows: "20", json: true }, io)
  );
  assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
  const echoed = (envelope.data!.log as string[]).find((line) => line.startsWith("runner-args "));
  assert.match(echoed!, /--flows 20/);
});

/** Every iteration stops in init: the run artifact records the stage, as the runner does. */
function setupFailingMain(): string {
  const doc = JSON.stringify({
    iterations: [0, 1].map((iteration) => ({
      iteration,
      seed: `ab${iteration}`,
      status: "failed",
      first_failure: { stage: "init", status: "returned_error", failure_message: "expect @pool.pool_account_a (2n7b): holds 0, not 5" }
    }))
  });
  return erroringSweepMain([0, 1])
    .replaceAll("init failed: airdrop exceeds admin balance", "expect @pool.pool_account_a (2n7b): holds 0, not 5")
    .replace(
      "fn main() {",
      `fn main() {\n    std::fs::create_dir_all("artifacts/sweep").unwrap();\n    std::fs::write("artifacts/sweep/guided-sim-run.json", ${JSON.stringify(doc)}).unwrap();`
    );
}

test("a run stopped in init is a setup failure, not evidence about the program", async () => {
  const cwd = await sweepCrate(setupFailingMain());
  const { exitCode, envelope } = await drive(cwd, (io) =>
    runSimRun(".riptide/sim", { out: ".riptide/sim/artifacts/sweep", json: true }, io)
  );
  assert.equal(exitCode, 1);
  assert.equal(envelope.error?.code, "sim_setup_failed");
  assert.equal(
    envelope.error!.message,
    "tick-0 setup failed before any flow ran, so the run is no evidence about the program: expect @pool.pool_account_a (2n7b): holds 0, not 5"
  );
  assert.match(envelope.error!.next, /^fix flows::init where it points/);

  // A crate built from a recipe points at the recipe instead.
  await writeFile(path.join(cwd, ".riptide", "sim", "src", "genesis.rs"), "// @generated by riptide sim generate\n", "utf8");
  const recipe = await drive(cwd, (io) => runSimRun(".riptide/sim", { out: ".riptide/sim/artifacts/sweep", json: true }, io));
  assert.equal(recipe.envelope.error?.code, "sim_setup_failed");
  assert.match(recipe.envelope.error!.next, /^fix the \[genesis\] step or expect it names in the adapter/);
});
