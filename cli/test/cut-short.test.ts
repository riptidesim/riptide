// What each command leaves and says when it is stopped half way, cannot write,
// or finds something half written. Drives the CLI as its own process, with a
// stand-in first on PATH in place of the Rust toolchain.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { deliver, workspace } from "./swept-workspace.js";

const CLI = path.resolve(process.cwd(), "dist", "src", "index.js");
// Root writes anywhere, so a read-only folder stops nothing.
const asUser = process.getuid?.() === 0 ? "runs as root" : false;

let tools: string;

before(async () => {
  tools = await mkdtemp(path.join(os.tmpdir(), "riptide-stand-in-"));
  await writeFile(
    path.join(tools, "cargo"),
    `#!/bin/sh
[ "$1" = metadata ] && exit 101
if [ "$1" = build ]; then
  eval "$BUILD"
  built=\${CARGO_TARGET_DIR:-$PWD/target}/release
  mkdir -p "$built"
  : > "$built/stand-in"
  echo "$built/stand-in: $PWD/src/main.rs" > "$built/stand-in.d"
  case "$*" in *message-format=json*)
    echo '{"reason":"compiler-artifact","executable":"'"$built"'/stand-in","target":{"kind":["bin"],"src_path":"'"$PWD"'/src/main.rs"}}';;
  esac
  exit 0
fi
echo $$ > sim.pid
while [ $# -gt 0 ]; do [ "$1" = --out ] && out=$2; shift; done
result() { mkdir -p "$out"; printf '{"status":"passed","base_seed":"%s","iterations":[],"totals":{}}' "$1" > "$out/guided-sim-run.json"; }
eval "$SIM"
`
  );
  await chmod(path.join(tools, "cargo"), 0o755);
});

after(() => rm(tools, { recursive: true, force: true }));

async function crate(): Promise<string> {
  const cwd = await workspace();
  const sim = path.join(cwd, ".riptide", "sim");
  await mkdir(path.join(sim, "src"), { recursive: true });
  await writeFile(path.join(sim, "Cargo.toml"), '[package]\nname = "stand-in"\n');
  await writeFile(path.join(sim, "src", "main.rs"), "fn main() {}\n");
  return cwd;
}

const env = (extra: Record<string, string>) => ({ ...process.env, PATH: `${tools}:${process.env.PATH}`, FORCE_COLOR: "0", ...extra });

interface Ended {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

function riptide(cwd: string, args: string[], extra: Record<string, string> = {}): Ended & { error: { code: string; message: string; next: string } } {
  const { status, signal, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd, env: env(extra), encoding: "utf8" });
  const envelope = args.includes("--json") ? JSON.parse(stdout) : {};
  assert.equal(args.includes("--json") && envelope.ok, args.includes("--json") && status === 0, stdout);
  return { status, signal, stdout, stderr, error: envelope.error };
}

async function until(ready: () => boolean): Promise<void> {
  for (let waited = 0; !ready(); waited += 20) {
    assert.ok(waited < 20_000, "it got that far");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Start a command, and send it `signal` once `ready`. */
async function stop(cwd: string, args: string[], signal: NodeJS.Signals, ready: (stderr: string) => boolean, extra: Record<string, string>): Promise<Ended> {
  // An earlier run in this folder left its own.
  await rm(pidFile(cwd), { force: true });
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env: env(extra) });
  let [stdout, stderr] = ["", ""];
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const ended = new Promise<Ended>((resolve) => child.once("close", (status, by) => resolve({ status, signal: by, stdout, stderr })));
  await until(() => ready(stderr));
  // The stand-in has said where it is; let the command read that.
  await new Promise((resolve) => setTimeout(resolve, 150));
  child.kill(signal);
  return ended;
}

const pidFile = (cwd: string) => path.join(cwd, ".riptide", "sim", "sim.pid");
const started = (cwd: string) => () => existsSync(pidFile(cwd)) && readFileSync(pidFile(cwd), "utf8").trim() !== "";

function isAlive(file: string): boolean {
  try {
    process.kill(Number(readFileSync(file, "utf8")), 0);
    return true;
  } catch {
    return false;
  }
}

function temporary(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => /riptide-run-|riptide-pdf-|\.tmp$|\.pdf\.html$/.test(name));
}

const HANG = 'echo "riptide sim iteration=2 seed=00ab" >&2; exec sleep 60';

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`sim run stopped by ${signal} ends its sim, removes its temporary folder and says where it was`, async () => {
    for (const args of [["--out", "out"], [], ["--firing-check"]]) {
      const cwd = await crate();
      const ended = await stop(cwd, ["sim", "run", ".riptide/sim", ...args, "--json"], signal, started(cwd), { SIM: HANG });
      assert.equal(ended.signal, signal);
      assert.equal(ended.stdout, "", "an interrupted command reports no result");
      assert.match(ended.stderr, new RegExp(`riptide sim run: stopped by ${signal} during iteration 2 \\(seed 00ab\\)`));
      assert.match(ended.stderr, /\n {2}next: /);
      assert.equal(isAlive(pidFile(cwd)), false, `no sim is left running with ${args.join(" ") || "no options"}`);
      assert.deepEqual(temporary(cwd), []);
    }
  });
}

test("a run folder whose run was stopped is refused by assess and sim surface, never passed over for another run", async () => {
  const cwd = await crate();
  const runs = ".riptide/sim/artifacts";
  await mkdir(path.join(cwd, runs, "smoke"), { recursive: true });
  await writeFile(
    path.join(cwd, runs, "smoke", "guided-sim-run.json"),
    JSON.stringify({ status: "passed", base_seed: "1", flows_per_iteration: 1, iterations: [], totals: { iterations: 1, flows: 1, tx_success: 1, expected_errors: 0, unexpected_errors: 0, errors: 0, panics: 0 } })
  );
  assert.equal(riptide(cwd, ["sim", "run", ".riptide/sim", "--out", `${runs}/main`, "--json"], { SIM: "result 1" }).status, 0);
  await stop(cwd, ["sim", "run", ".riptide/sim", "--out", `${runs}/main`], "SIGTERM", started(cwd), { SIM: HANG });

  const assessed = riptide(cwd, ["assess", ".riptide", "--json"]);
  assert.equal(assessed.status, 1);
  assert.equal(assessed.error.code, "assess_run_unfinished");
  assert.match(assessed.error.message, /sim\/artifacts\/main was stopped by SIGTERM/);
  const surfaced = riptide(cwd, ["sim", "surface", `${runs}/main`, "--json"]);
  assert.equal(surfaced.error.code, "sim_surface_run_not_found");
  assert.match(surfaced.error.message, /was stopped by SIGTERM/);

  await writeFile(path.join(cwd, runs, "main", "failing-seed.txt"), "an earlier run's");
  assert.equal(riptide(cwd, ["sim", "run", ".riptide/sim", "--out", `${runs}/main`, "--json"], { SIM: "result 1" }).status, 0, "the folder can be run into again");
  assert.deepEqual(readdirSync(path.join(cwd, runs, "main")).sort(), ["guided-sim-run.json", "rerun.sh", "run-provenance.json"]);
});

/** The mark a run leaves in its folder, as the run that `stop` killed wrote it. */
const MARK = "run-unfinished.json";
const RUNS = ".riptide/sim/artifacts";
const intoMain = ["sim", "run", ".riptide/sim", "--out", `${RUNS}/main`, "--json"];
const correctness = (seed: string) =>
  `mkdir -p "$out"; printf '%s' '${JSON.stringify({ status: "passed", base_seed: seed, flows_per_iteration: 1, iterations: [], totals: { iterations: 1, flows: 1, tx_success: 1, expected_errors: 0, unexpected_errors: 0, errors: 0, panics: 0 } })}' > "$out/guided-sim-run.json"`;

test("a run stopped after its sim finished, but before the command did, is not read as finished", async () => {
  for (const signal of ["SIGTERM", "SIGINT", "SIGKILL"] as const) {
    const cwd = await crate();
    const written = path.join(cwd, ".riptide", "sim", "written");
    const ended = await stop(cwd, intoMain, signal, () => existsSync(written), { SIM: `${correctness("1")}; : > written; exec sleep 60` });
    if (signal !== "SIGKILL") assert.match(ended.stderr, /holds no result/);
    else process.kill(Number(readFileSync(pidFile(cwd), "utf8")), "SIGKILL");
    assert.equal(riptide(cwd, ["assess", ".riptide", "--json"]).error.code, "assess_run_unfinished", signal);
    assert.equal(existsSync(path.join(cwd, RUNS, "main", "guided-sim-run.json")), false, signal);
  }
});

test("a killed run's sim, still running, cannot put its result in a later run's folder", async () => {
  for (const [SECOND, code] of [["", 0], ["exit 101", 101]] as const) {
    const cwd = await crate();
    const sim = path.join(cwd, ".riptide", "sim");
    await stop(cwd, intoMain, "SIGKILL", started(cwd), { SIM: `while [ ! -e go ]; do sleep 0.05; done; ${correctness("1")}; : > late` });
    // The first sim writes while the second run builds, or after it has finished.
    const late = ": > go; while [ ! -e late ]; do sleep 0.05; done;";
    const second = riptide(cwd, intoMain, { BUILD: code ? `${late} ${SECOND}` : "", SIM: correctness("2") });
    assert.equal(second.status, code);
    await writeFile(path.join(sim, "go"), "");
    await until(() => existsSync(path.join(sim, "late")));
    const assessed = riptide(cwd, ["assess", ".riptide", "--json"]);
    if (code) assert.equal(assessed.error.code, "assess_run_unfinished");
    else assert.equal(JSON.parse(await readFile(path.join(cwd, RUNS, "main", "guided-sim-run.json"), "utf8")).base_seed, "2");
  }
});

test("a run whose crate changed under it leaves no result to assess", async () => {
  const cwd = await crate();
  const run = riptide(cwd, intoMain, { SIM: `echo "// edited" >> src/main.rs; ${correctness("1")}` });
  assert.equal(run.error.code, "sim_run_inputs_changed");
  const { error } = riptide(cwd, ["assess", ".riptide", "--json"]);
  assert.equal(error.code, "assess_run_unfinished");
  assert.match(error.message, /is not kept, because its sim crate changed while it ran/);
});

test("a failing run keeps its result, and one that fails without a result says so", async () => {
  const cwd = await crate();
  const failing = `echo "riptide sim failure iteration=0 seed=00ab" >&2; ${correctness("1")}; echo 00ab > "$out/failing-seed.txt"; exit 1`;
  assert.equal(riptide(cwd, intoMain, { SIM: failing }).error.code, "sim_run_failed");
  assert.deepEqual(readdirSync(path.join(cwd, RUNS, "main")).sort(), ["failing-seed.txt", "guided-sim-run.json", "rerun.sh"]);
  assert.equal(riptide(cwd, ["assess", ".riptide", "--json"]).status, 0);
  riptide(cwd, intoMain, { SIM: "exit 1" });
  assert.equal(riptide(cwd, ["assess", ".riptide", "--json"]).error.code, "assess_run_unfinished");
});

test("a run whose mark was deleted does not mark the result of the run that came after it", async () => {
  const cwd = await crate();
  const first = spawn(process.execPath, [CLI, ...intoMain], { cwd, env: env({ SIM: "while [ ! -e go ]; do sleep 0.05; done; exit 1" }), stdio: "ignore" });
  const ended = new Promise((resolve) => first.once("close", resolve));
  await until(started(cwd));
  await rm(path.join(cwd, RUNS, "main", MARK));
  assert.equal(riptide(cwd, intoMain, { SIM: correctness("2") }).status, 0);
  await writeFile(path.join(cwd, ".riptide", "sim", "go"), "");
  assert.equal(await ended, 1);
  assert.deepEqual(readdirSync(path.join(cwd, RUNS, "main")).sort(), ["guided-sim-run.json", "rerun.sh", "run-provenance.json"]);
  assert.equal(riptide(cwd, ["assess", ".riptide", "--json"]).status, 0);
});

test("a crate in a read-only folder runs when cargo builds elsewhere, and leaves nothing temporary", { skip: asUser }, async () => {
  const cwd = await crate();
  const sim = path.join(cwd, ".riptide", "sim");
  await chmod(sim, 0o555);
  try {
    const run = riptide(cwd, ["sim", "run", ".riptide/sim", "--out", "out", "--json"], { SIM: "result 1", CARGO_TARGET_DIR: path.join(cwd, "built") });
    assert.equal(run.status, 0, run.stdout);
    assert.deepEqual(readdirSync(path.join(cwd, "out")).sort(), ["guided-sim-run.json", "rerun.sh", "run-provenance.json"]);
    assert.deepEqual(temporary(cwd), []);
  } finally {
    await chmod(sim, 0o755);
  }
});

test("a run stopped before it takes its folder says the earlier result is still there", async () => {
  const cwd = await crate();
  assert.equal(riptide(cwd, intoMain, { SIM: correctness("1") }).status, 0);
  // Cargo.lock as a pipe holds the command where it reads the crate, before it takes the folder.
  const lock = path.join(cwd, ".riptide", "sim", "Cargo.lock");
  assert.equal(spawnSync("mkfifo", [lock]).status, 0);
  const child = spawn(process.execPath, [CLI, ...intoMain], { cwd, env: env({ SIM: HANG }) });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const ended = new Promise((resolve) => child.once("close", (_status, signal) => resolve(signal)));
  await until(() => temporary(cwd).length > 0);
  child.kill("SIGTERM");
  assert.equal(await ended, "SIGTERM");
  assert.match(stderr, /main is as it was/);
  assert.equal(existsSync(path.join(cwd, RUNS, "main", "guided-sim-run.json")), true);
});

test("a killed run's mark does not hold its folder once another process has its number", async () => {
  const cwd = await crate();
  const mark = path.join(cwd, RUNS, "main", MARK);
  await stop(cwd, intoMain, "SIGKILL", started(cwd), { SIM: HANG });
  process.kill(Number(readFileSync(pidFile(cwd), "utf8")), "SIGKILL");
  const left = JSON.parse(await readFile(mark, "utf8"));
  // This test's own process has the number now, as a container's process 1 does at every start.
  const reused = { ...left, process: left.process.replace(/^\d+/, String(process.pid)) };
  for (const taken of [reused, { ...left, process: "0" }, { ...left, process: "-1" }, { ...left, process: 1 }]) {
    await writeFile(mark, JSON.stringify(taken));
    assert.match(riptide(cwd, ["assess", ".riptide", "--json"]).error.next, /^rerun it with /);
    assert.equal(riptide(cwd, intoMain, { SIM: correctness("1") }).status, 0, JSON.stringify(taken));
    assert.equal(existsSync(mark), false);
  }
});

test("assess and sim surface say how to go on when the run that holds a folder does not exist", async (t) => {
  const cwd = await crate();
  const first = spawn(process.execPath, [CLI, ...intoMain], { cwd, env: env({ SIM: "while [ ! -e go ]; do sleep 0.05; done; result 1" }), stdio: "ignore" });
  const ended = new Promise((resolve) => first.once("close", resolve));
  t.after(() => first.kill());
  await until(started(cwd));
  for (const args of [["assess", ".riptide"], ["sim", "surface", `${RUNS}/main`]]) {
    const { error } = riptide(cwd, [...args, "--json"]);
    assert.match(error.message, new RegExp(`still running \\(process ${first.pid}\\)`));
    assert.match(error.next, /wait for .*; if no such run exists, delete \S*sim\/artifacts\/main\/run-unfinished\.json/);
  }
  await writeFile(path.join(cwd, ".riptide", "sim", "go"), "");
  assert.equal(await ended, 0);
});

test("a stopped run is not hidden by an earlier surface, nor by a link to its folder", async () => {
  const cwd = await workspace();
  await deliver(cwd, "001");
  assert.equal(riptide(cwd, ["assess", ".riptide", "--json"]).status, 0);
  const stopped = path.join(cwd, "stopped");
  await mkdir(stopped);
  await writeFile(path.join(stopped, MARK), JSON.stringify({ schema_version: "run-unfinished.v1", process: null, ended: "was stopped by SIGTERM" }));
  await symlink(stopped, path.join(cwd, RUNS, "linked"));
  const { error } = riptide(cwd, ["assess", ".riptide", "--json"]);
  assert.equal(error.code, "assess_run_unfinished");
  assert.match(error.message, /sim\/artifacts\/linked was stopped by SIGTERM/);
});

test("what a killed sim run leaves is removed by the next one, and its folder says it was killed", async () => {
  const cwd = await crate();
  for (const args of [["--out", "out"], []]) {
    await stop(cwd, ["sim", "run", ".riptide/sim", ...args, "--json"], "SIGKILL", started(cwd), { SIM: HANG });
    process.kill(Number(readFileSync(pidFile(cwd), "utf8")), "SIGKILL");
  }
  assert.match(riptide(cwd, ["assess", "out", "--json"]).error.message, /was killed before it wrote its result/);
  assert.equal(temporary(cwd).length, 1);
  assert.equal(riptide(cwd, ["sim", "run", ".riptide/sim", "--json"], { SIM: "result 1" }).status, 0);
  assert.deepEqual(temporary(cwd), []);
});

test("sim run says which signal killed the simulation, and where", async () => {
  for (const [signal, status, next] of [
    ["SEGV", 139, /unbounded recursion/],
    ["KILL", 137, /out of memory/]
  ] as const) {
    const SIM = `echo "riptide sim iteration=4 seed=00cd" >&2; kill -${signal} $$`;
    const json = riptide(await crate(), ["sim", "run", ".riptide/sim", "--out", "out", "--json"], { SIM });
    assert.equal(json.status, status);
    assert.equal(json.error.code, "sim_runner_killed");
    assert.match(json.error.message, new RegExp(`killed by SIG${signal} during iteration 4 \\(seed 00cd\\)`));
    assert.match(json.error.next, next);
    const human = riptide(await crate(), ["sim", "run", ".riptide/sim"], { SIM });
    assert.equal(human.status, status);
    assert.match(human.stderr, new RegExp(`killed by SIG${signal}[\\s\\S]*next: `));
  }
});

test("sim run tells a missing toolchain and a build out of memory from a compiler error", async () => {
  const build = async (BUILD: string) => riptide(await crate(), ["sim", "run", ".riptide/sim", "--json"], { BUILD });
  for (const line of [
    "error: rustup could not choose a version of cargo to run, because one wasn't specified explicitly, and no default is configured.",
    "error: toolchain '1.90.0-x86_64-unknown-linux-gnu' is not installed",
    "error: could not execute process `rustc -vV` (never executed)"
  ]) {
    const { status, error } = await build(`cat >&2 <<'X'\n${line}\nX\nexit 1`);
    assert.equal(status, 2);
    assert.equal(error.code, "sim_cargo_unavailable", line);
    assert.match(error.next, /install the Rust toolchain/);
  }
  const memory = await build(`echo "  process didn't exit successfully: rustc (signal: 9, SIGKILL: kill)" >&2; exit 101`);
  assert.equal(memory.error.code, "sim_build_failed");
  assert.match(memory.error.next, /out of memory/);
  const compiler = await build('echo "error[E0425]: cannot find value x" >&2; exit 101');
  assert.match(compiler.error.next, /fix the compiler errors/);

  const bare = path.join(await workspace(), "bin");
  await mkdir(bare);
  await symlink(process.execPath, path.join(bare, "node"));
  const none = riptide(await crate(), ["sim", "run", ".riptide/sim"], { PATH: bare });
  assert.equal(none.status, 2);
  assert.match(none.stderr, /failed to start cargo[\s\S]*next: install the Rust toolchain/);
});

test("sim run does not report success for a run that wrote no whole result", async () => {
  for (const SIM of ["true", `result 1; printf '{"status":"pas' > "$out/guided-sim-run.json"`]) {
    const cwd = await crate();
    const { status, error } = riptide(cwd, ["sim", "run", ".riptide/sim", "--out", "out", "--json"], { SIM });
    assert.equal(status, 2);
    assert.equal(error.code, "sim_run_result_missing");
    assert.equal(riptide(cwd, ["assess", "out", "--json"]).error.code, "assess_run_unfinished");
  }
});

test("a second sim run into a folder in use is refused, and each reports its own result", async () => {
  const cwd = await crate();
  const args = ["sim", "run", ".riptide/sim", "--out", "out", "--json"];
  const first = spawn(process.execPath, [CLI, ...args], { cwd, env: env({ SIM: "while [ ! -e go ]; do sleep 0.05; done; result 1" }) });
  let stdout = "";
  first.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  const ended = new Promise((resolve) => first.once("close", resolve));
  await until(started(cwd));

  const second = riptide(cwd, args, { SIM: "result 2" });
  assert.equal(second.status, 2);
  assert.equal(second.error.code, "sim_run_out_busy");
  assert.match(second.error.message, new RegExp(`process ${first.pid}`));
  const elsewhere = riptide(cwd, ["sim", "run", ".riptide/sim", "--out", "other", "--json"], { SIM: "result 2" });
  assert.equal(JSON.parse(elsewhere.stdout).data.run.base_seed, "2");

  await writeFile(path.join(cwd, ".riptide", "sim", "go"), "");
  assert.equal(await ended, 0, stdout);
  assert.equal(JSON.parse(stdout).data.run.base_seed, "1");
});

test("a folder that cannot be written is one envelope that names it, with exit 2", { skip: asUser }, async () => {
  const cwd = await workspace();
  const [before, now] = [await deliver(cwd, "001"), await deliver(cwd, "002")];
  const closed = path.join(cwd, "closed");
  await mkdir(closed);
  await chmod(closed, 0o555);
  await chmod(path.join(cwd, before), 0o555);
  try {
    const cases: Array<[string[], string]> = [
      [["assess", ".riptide", "--out", "closed/003"], "assess_write_failed"],
      [["assess", ".riptide", "--out", "closed"], "assess_write_failed"],
      [["validate", before, "--html"], "validate_write_failed"],
      [["delta", before, now, "--html", "closed/page.html"], "delta_write_failed"],
      [["sim", "surface", ".riptide/sim/artifacts/sweep", "--out", "closed"], "sim_surface_write_failed"],
      [["sim", "run", ".riptide/sim", "--out", "closed/run"], "sim_run_write_failed"]
    ];
    for (const [args, code] of cases) {
      // The crate the runs above came from has none, and giving it one makes them stale.
      if (args[1] === "run") await writeFile(path.join(cwd, ".riptide", "sim", "Cargo.toml"), '[package]\nname = "stand-in"\n');
      const { status, error } = riptide(cwd, [...args, "--json"]);
      assert.equal(status, 2, args.join(" "));
      assert.equal(error.code, code);
      assert.match(error.message, /could not write .*: permission denied/);
      assert.match(error.next, /^make .* writable, or name another folder, then rerun/);
      const human = riptide(cwd, args);
      assert.equal(human.status, 2);
      assert.match(human.stderr, /permission denied[\s\S]*next: make /);
    }
  } finally {
    await chmod(closed, 0o755);
    await chmod(path.join(cwd, before), 0o755);
  }
});

test("a full disk is named as one", { skip: existsSync("/dev/full") ? false : "needs /dev/full" }, async () => {
  const cwd = await workspace();
  const { status, error } = riptide(cwd, ["delta", await deliver(cwd, "001"), await deliver(cwd, "002"), "--html", "/dev/full", "--json"]);
  assert.equal(status, 2);
  assert.match(error.message, /could not write \/dev\/full: the disk is full/);
  assert.match(error.next, /free space/);
});

test("a surface that cannot be written whole leaves the previous one as it was", async () => {
  const cwd = await workspace();
  await deliver(cwd, "001");
  const root = path.join(cwd, "root");
  const args = ["sim", "surface", ".riptide/sim/artifacts/sweep", "--out", "root", "--json"];
  assert.equal(riptide(cwd, args).status, 0);
  const others = ["risk-surface.json", "retention-manifest.json"];
  for (const file of others) await writeFile(path.join(root, file), "previous");
  await rm(path.join(root, "campaign-summary.json"));
  await mkdir(path.join(root, "campaign-summary.json"));
  assert.equal(riptide(cwd, args).error.code, "sim_surface_write_failed");
  for (const file of others) assert.equal(await readFile(path.join(root, file), "utf8"), "previous");
  assert.deepEqual(temporary(root), []);
});

test("assess names a half-written file and what to delete, for a run and for an earlier render", async () => {
  const cwd = await workspace();
  await deliver(cwd, "001");
  await mkdir(path.join(cwd, "half"));
  await writeFile(path.join(cwd, "half", "assessment.json"), '{"assessment_digest":"');
  const rendered = riptide(cwd, ["assess", ".riptide", "--out", "half", "--json"]);
  assert.equal(rendered.status, 1);
  assert.match(rendered.error.message, /half\/assessment\.json is not a whole file/);
  assert.match(rendered.error.next, /^delete /);

  const other = await workspace();
  await mkdir(path.join(other, "ws", "sim", "artifacts", "main"), { recursive: true });
  await writeFile(path.join(other, "ws", "sim", "artifacts", "main", "guided-sim-run.json"), '{"status":"pas');
  const run = riptide(other, ["assess", "ws", "--json"]);
  assert.equal(run.error.code, "assess_artifact_malformed");
  assert.match(run.error.message, /ws\/sim\/artifacts\/main\/guided-sim-run\.json/);
  assert.match(run.error.next, /cut short/);
});

test("a PDF that cannot be printed says so, keeps the Assessment, and leaves no browser and no half PDF", async () => {
  const cwd = await workspace();
  await deliver(cwd, "001");
  const browser = path.join(cwd, "browser");
  const pid = path.join(cwd, "browser.pid");
  const print = async (out: string, script: string | null) => {
    if (script) await writeFile(browser, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return riptide(cwd, ["assess", ".riptide", "--out", out, "--pdf", "--json"], { RIPTIDE_CHROMIUM: script ? browser : path.join(cwd, "none") });
  };
  for (const [out, script, why] of [
    ["p1", null, /could not be started/],
    ["p2", "exit 0", /exited without printing one/],
    ["p3", "exit 7", /exited with code 7/],
    ["p4", "kill -SEGV $$", /was killed by SIGSEGV/]
  ] as const) {
    const { status, error } = await print(out, script);
    assert.equal(status, 2);
    assert.equal(error.code, "assess_pdf_failed");
    assert.match(error.message, why);
    assert.match(error.next, /RIPTIDE_CHROMIUM/);
    assert.deepEqual(readdirSync(path.join(cwd, out)).sort(), ["assessment.html", "assessment.json", "assessment.md"]);
  }

  await writeFile(browser, `#!/bin/sh\necho $$ > '${pid}'\nexec sleep 60\n`, { mode: 0o755 });
  const args = ["assess", ".riptide", "--out", "p5", "--pdf", "--json"];
  const ended = await stop(cwd, args, "SIGTERM", () => existsSync(pid) && readFileSync(pid, "utf8") !== "", { RIPTIDE_CHROMIUM: browser });
  assert.equal(ended.signal, "SIGTERM");
  assert.match(ended.stderr, /stopped by SIGTERM while printing assessment\.pdf; the Assessment itself is written/);
  assert.equal(isAlive(pid), false);
  assert.deepEqual(readdirSync(path.join(cwd, "p5")).sort(), ["assessment.html", "assessment.json", "assessment.md"]);
});
