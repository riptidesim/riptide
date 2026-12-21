import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { changedRunFile, crateInputsSha256, crateSourcesSha256, runPrograms, runSnapshots } from "../src/sim/provenance.js";

async function put(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function crateWithRuntime(): Promise<{ crate: string; runtime: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "riptide-provenance-"));
  const crate = path.join(root, "sim");
  const runtime = path.join(root, "runtime");
  await put(path.join(runtime, "Cargo.toml"), '[package]\nname = "riptide-sim"\n');
  await put(path.join(runtime, "src", "lib.rs"), "pub fn step() {}\n");
  await put(
    path.join(crate, "Cargo.toml"),
    '[package]\nname = "pool-sim"\n\n[dependencies]\nriptide-sim = { path = "../runtime" }\n'
  );
  await put(path.join(crate, "Riptide.toml"), '[[sim.accounts]]\naddress = "11111111111111111111111111111111"\nfilename = "accounts/oracle.json"\n');
  await put(path.join(crate, "accounts", "oracle.json"), "{}\n");
  await put(path.join(crate, "src", "flows.rs"), "fn deposit() {}\n");
  return { crate, runtime };
}

test("the crate inputs digest changes with the sim's sources, its runtime and the snapshots it loads", async () => {
  const { crate, runtime } = await crateWithRuntime();
  const base = await crateInputsSha256(crate);
  assert.equal(await crateInputsSha256(crate), base, "stable when nothing changed");

  await put(path.join(crate, "target", "release", "pool-sim"), "binary");
  await put(path.join(crate, "artifacts", "sweep", "guided-sim-run.json"), "{}");
  assert.equal(await crateInputsSha256(crate), base, "build output and runs are not inputs");

  await put(path.join(runtime, "src", "lib.rs"), "pub fn step() { /* edited */ }\n");
  const runtimeEdited = await crateInputsSha256(crate);
  assert.notEqual(runtimeEdited, base, "a local runtime edit is an input change");

  await put(path.join(crate, "accounts", "oracle.json"), '{"lamports":1}\n');
  const snapshotEdited = await crateInputsSha256(crate);
  assert.notEqual(snapshotEdited, runtimeEdited, "an account snapshot Riptide.toml loads is an input");

  await put(path.join(crate, "src", "flows.rs"), "fn deposit() { /* edited */ }\n");
  assert.notEqual(await crateInputsSha256(crate), snapshotEdited);
});

test("the digest follows path dependencies of path dependencies", async () => {
  const { crate, runtime } = await crateWithRuntime();
  const math = path.join(path.dirname(runtime), "math");
  await put(path.join(math, "Cargo.toml"), '[package]\nname = "math"\n');
  await put(path.join(math, "src", "lib.rs"), "pub fn add() {}\n");
  await put(path.join(runtime, "Cargo.toml"), '[package]\nname = "riptide-sim"\n\n[dependencies]\nmath = { path = "../math" }\n');
  const before = await crateInputsSha256(crate);
  await put(path.join(math, "src", "lib.rs"), "pub fn add() { /* edited */ }\n");
  assert.notEqual(await crateInputsSha256(crate), before);
});

test("a source module under src/target/ or a symlinked source file is hashed", async () => {
  const { crate } = await crateWithRuntime();
  await put(path.join(crate, "src", "target", "mod.rs"), "pub fn aim() {}\n");
  const shared = path.join(path.dirname(crate), "shared-flows.rs");
  await put(shared, "fn shared() {}\n");
  await symlink(shared, path.join(crate, "src", "shared.rs"));
  const before = await crateInputsSha256(crate);

  await put(path.join(crate, "src", "target", "mod.rs"), "pub fn aim() { /* edited */ }\n");
  const afterModule = await crateInputsSha256(crate);
  assert.notEqual(afterModule, before, "src/target/ is source, not build output");

  await put(shared, "fn shared() { /* edited */ }\n");
  assert.notEqual(await crateInputsSha256(crate), afterModule, "a symlinked source file is followed");
});

test("fork snapshots are not crate inputs: the run records the ones it loaded", async () => {
  const { crate } = await crateWithRuntime();
  await put(
    path.join(crate, "Riptide.toml"),
    '[[sim.fork]]\naddress = "11111111111111111111111111111111"\ncluster = "mainnet"\nfilename = "snap/account.bin"\n'
  );
  await put(path.join(crate, "snap", "account.bin"), '{"lamports":1}');
  const inputs = await crateInputsSha256(crate);
  const sources = await crateSourcesSha256(crate);

  // A run fetching or refreshing a snapshot, or a file landing beside one, is not an edit of the crate.
  await put(path.join(crate, "snap", "account.bin"), '{"lamports":2}');
  await put(path.join(crate, "snap", "notes.json"), "{}");
  await put(path.join(crate, "fork-cache", "mainnet", "Other.json"), "{}");
  assert.equal(await crateInputsSha256(crate), inputs);

  // The lockfile the build resolves is left out of the during-run comparison.
  await put(path.join(crate, "Cargo.lock"), "# resolved\n");
  assert.notEqual(await crateInputsSha256(crate), inputs);
  assert.equal(await crateSourcesSha256(crate), sources);
});

test("a recorded snapshot or program that no longer hashes the same is reported", async () => {
  const { crate } = await crateWithRuntime();
  await put(path.join(crate, "snap", "account.bin"), '{"lamports":1}');
  const recorded = { path: "snap/account.bin", sha256: createHash("sha256").update('{"lamports":1}').digest("hex") };
  assert.equal(await changedRunFile(crate, [recorded]), null);
  await put(path.join(crate, "snap", "account.bin"), '{"lamports":2}');
  assert.equal(await changedRunFile(crate, [recorded]), path.join(crate, "snap", "account.bin"));
  assert.deepEqual(runSnapshots({ snapshots: [recorded] }), [recorded]);
  assert.equal(runSnapshots({}), null);
});

test("a symlink back up the source tree is walked once", async () => {
  const { crate } = await crateWithRuntime();
  await symlink(".", path.join(crate, "src", "loop-a"));
  await symlink(".", path.join(crate, "src", "loop-b"));
  const started = Date.now();
  await crateInputsSha256(crate);
  assert.ok(Date.now() - started < 2000, "the walk does not revisit the same directory");
});

test("a run that loaded no .so is told apart from a runtime that did not record programs", () => {
  assert.deepEqual(runPrograms({ programs: [] }), []);
  assert.equal(runPrograms({}), null);
});

test("a recorded path resolves from the crate's real directory, as the runtime opened it", async () => {
  // The crate is reached through a symlink; the runtime ran in its real directory.
  const { crate } = await crateWithRuntime();
  const outside = path.join(path.dirname(crate), "elsewhere", "deeper");
  await mkdir(outside, { recursive: true });
  const linked = path.join(outside, "sim");
  await symlink(crate, linked);
  await put(path.join(path.dirname(crate), "accounts", "a.json"), '{"lamports":1}');
  const recorded = { path: "../accounts/a.json", sha256: createHash("sha256").update('{"lamports":1}').digest("hex") };
  assert.equal(await changedRunFile(linked, [recorded]), null);
});
