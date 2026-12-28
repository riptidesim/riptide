import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { runSimRun } from "../src/commands/sim.js";
import { tempDir } from "./temp-dir.js";

// Every generated sim crate of one program has the same name, so in a target
// folder two projects share, cargo takes the other project's binary as fresh.
async function project(root: string, name: string): Promise<string> {
  const cwd = path.join(root, name);
  const dir = path.join(cwd, ".riptide", "sim");
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(path.join(dir, "Cargo.toml"), '[package]\nname = "stand-in-sim"\nversion = "0.0.0"\nedition = "2021"\n\n[workspace]\n');
  await writeFile(path.join(dir, "src", "main.rs"), `fn main() { println!("sim of project ${name}"); }\n`);
  return cwd;
}

async function run(cwd: string): Promise<string> {
  let printed = "";
  const write = (chunk: string) => void (printed += chunk);
  const code = await runSimRun(".riptide/sim", {}, { cwd, stdoutWrite: write, stderrWrite: write });
  assert.equal(code, 0, printed);
  return printed;
}

/** `other` is written first, so its sources are older than the build of `first`. */
async function eachRunsItsOwnSim(root: string): Promise<void> {
  const other = await project(root, "other");
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const first = await project(root, "first");
  assert.match(await run(first), /sim of project first/);
  assert.match(await run(other), /sim of project other/);
}

test("sim run runs its own crate when CARGO_TARGET_DIR is shared between projects", async () => {
  const root = await tempDir("riptide-shared-target-env-");
  const before = process.env.CARGO_TARGET_DIR;
  process.env.CARGO_TARGET_DIR = path.join(root, "shared");
  try {
    await eachRunsItsOwnSim(root);
  } finally {
    if (before === undefined) delete process.env.CARGO_TARGET_DIR;
    else process.env.CARGO_TARGET_DIR = before;
  }
});

test("sim run runs its own crate when cargo's config shares a target-dir between projects", async () => {
  const root = await tempDir("riptide-shared-target-config-");
  await mkdir(path.join(root, ".cargo"), { recursive: true });
  await writeFile(path.join(root, ".cargo", "config.toml"), `[build]\ntarget-dir = ${JSON.stringify(path.join(root, "shared"))}\n`);
  await eachRunsItsOwnSim(root);
});

test("sim run runs its own crate when cargo's config shares a build-dir between projects", async () => {
  const root = await tempDir("riptide-shared-build-dir-");
  await mkdir(path.join(root, ".cargo"), { recursive: true });
  await writeFile(path.join(root, ".cargo", "config.toml"), `[build]\nbuild-dir = ${JSON.stringify(path.join(root, "shared"))}\n`);
  await eachRunsItsOwnSim(root);
});

// Both crates' target/ lead to one folder, so each path looks like the crate's own.
test("sim run runs its own crate when two projects' target/ link to one folder", async () => {
  const root = await tempDir("riptide-linked-target-");
  const store = path.join(root, "store");
  await mkdir(store);
  const other = await project(root, "other");
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const first = await project(root, "first");
  for (const cwd of [first, other]) await symlink(store, path.join(cwd, ".riptide", "sim", "target"));
  assert.match(await run(first), /sim of project first/);
  assert.match(await run(other), /sim of project other/);
});
