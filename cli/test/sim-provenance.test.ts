import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crateInputsSha256 } from "../src/sim/provenance.js";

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
