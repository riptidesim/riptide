// compiledSources against real cargo builds of tiny crates with no
// dependencies: what the compiler read, found where cargo put it.

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { compiledSources } from "../src/sim/provenance.js";

const run = promisify(execFile);

async function put(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function tinyCrate(dir: string, name: string, main = "fn main() {}\n"): Promise<void> {
  await put(path.join(dir, "Cargo.toml"), `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2021"\n\n[workspace]\n`);
  await put(path.join(dir, "src", "main.rs"), main);
}

async function build(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await run("cargo", ["build", "--release", "--quiet"], { cwd: dir, env });
}

function paths(result: Awaited<ReturnType<typeof compiledSources>>): string[] {
  assert.ok("files" in result, "missing" in result ? result.missing : "");
  return result.files.map((file) => file.path);
}

test("an included file and every file under a directory a build script watches are listed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "riptide-compiled-"));
  const crate = path.join(root, "sim");
  await tinyCrate(crate, "compiled-included", 'const _NOTES: &str = include_str!("../../notes.txt");\nfn main() {}\n');
  await put(path.join(root, "notes.txt"), "strategy\n");
  await put(path.join(crate, "build.rs"), 'fn main() {\n    println!("cargo:rerun-if-changed=inputs");\n}\n');
  await put(path.join(crate, "inputs", "rates.csv"), "1,2\n");
  await build(crate);
  const listed = paths(await compiledSources(crate));
  for (const file of ["../notes.txt", "inputs/rates.csv", "src/main.rs"]) assert.ok(listed.includes(file), listed.join(", "));
});

test("a same-named crate's build in a shared target directory never lends this one its files", async () => {
  // Both written before either builds: cargo takes the second as fresh and reuses the first's binary.
  const root = await mkdtemp(path.join(os.tmpdir(), "riptide-compiled-shared-"));
  const env = { ...process.env, CARGO_TARGET_DIR: path.join(root, "target") };
  const [first, second] = [path.join(root, "a"), path.join(root, "b")];
  await tinyCrate(first, "same-name-sim");
  await tinyCrate(second, "same-name-sim");
  await build(first, env);
  const saved = process.env.CARGO_TARGET_DIR;
  process.env.CARGO_TARGET_DIR = env.CARGO_TARGET_DIR;
  try {
    const result = await compiledSources(second);
    if ("files" in result) {
      // Cargo rebuilt it after all: then the list must be this crate's own.
      assert.ok(result.files.some((file) => file.path === "src/main.rs"));
      assert.ok(!result.files.some((file) => file.path.includes("/a/")), result.files.map((file) => file.path).join(", "));
    } else {
      assert.match(result.missing, /describes another crate's build/);
    }
  } finally {
    if (saved === undefined) delete process.env.CARGO_TARGET_DIR;
    else process.env.CARGO_TARGET_DIR = saved;
  }
});

test("a configured target triple's dep-info is the one read", async () => {
  const { stdout } = await run("rustc", ["-vV"]);
  const host = /^host: (.+)$/m.exec(stdout)![1]!;
  const crate = await mkdtemp(path.join(os.tmpdir(), "riptide-compiled-triple-"));
  await tinyCrate(crate, "compiled-triple");
  await put(path.join(crate, ".cargo", "config.toml"), `[build]\ntarget = "${host}"\n`);
  await build(crate);
  assert.ok(paths(await compiledSources(crate)).includes("src/main.rs"));
});

test("dep-info written relative to a base directory is refused, not read from the wrong place", async () => {
  const crate = await mkdtemp(path.join(os.tmpdir(), "riptide-compiled-basedir-"));
  await tinyCrate(crate, "compiled-basedir");
  await put(path.join(crate, ".cargo", "config.toml"), '[build]\ndep-info-basedir = "."\n');
  await build(crate);
  const result = await compiledSources(crate);
  assert.ok("missing" in result);
  assert.match(result.missing, /relative to a base directory \(build\.dep-info-basedir\)/);
});

test("a virtual workspace builds and lists its default member's binary", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "riptide-compiled-workspace-"));
  await put(path.join(root, "Cargo.toml"), '[workspace]\nmembers = ["sim", "tools"]\ndefault-members = ["sim"]\nresolver = "2"\n');
  for (const member of ["sim", "tools"]) {
    await put(path.join(root, member, "Cargo.toml"), `[package]\nname = "ws-${member}"\nversion = "0.1.0"\nedition = "2021"\n`);
    await put(path.join(root, member, "src", "main.rs"), "fn main() {}\n");
  }
  await build(root);
  assert.deepEqual(paths(await compiledSources(root)), ["sim/src/main.rs"]);
});
