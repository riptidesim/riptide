// What a run came from: the sim crate and the inputs it was built and run
// with. `sim run --out` writes it beside the run, `sim surface` checks it and
// carries it into the summary, and readiness counts a surface only while the
// crate still hashes the same.
//
// This checks local freshness and consistency, not authenticity: whoever can
// rewrite the artifacts can recompute every digest.

import { execFile, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { compareCodePoints } from "../compare.js";
import { canonicalJson, sha256Hex } from "../state-pack/json.js";
import { parseToml } from "../toml.js";

export const RUN_PROVENANCE_FILE = "run-provenance.json";
// v4: provenance records every source file the compiler read (cargo's dep-info).
export const RUN_PROVENANCE_SCHEMA = "riptide-run-provenance.v4";
export const CRATE_INPUTS_SCHEMA = "riptide-crate-inputs.v2";

/** A file the run loaded: the path the runtime read, relative to the sim crate, and its bytes' sha256. */
export interface RunFile {
  path: string;
  sha256: string;
}

export interface RunProgram extends RunFile {
  program_id: string;
}

export interface RunProvenance {
  schema_version: typeof RUN_PROVENANCE_SCHEMA;
  /** sha256 of the `guided-sim-run.json` bytes this describes. */
  run_sha256: string;
  /** Posix path from the run directory to the sim crate. */
  crate: string;
  /** The crate's `package.name`, when its manifest has one. */
  package: string | null;
  /** {@link crateInputsSha256} of the crate when it was built and run. */
  inputs_sha256: string;
  /** Every source file the compiler read to build the sim, as {@link compiledSources} found them. */
  compiled: RunFile[];
}

/** Crate-root files that change what the sweep compiles or how it runs. */
const ROOT_FILES = [
  "Cargo.toml",
  "Cargo.lock",
  "Riptide.toml",
  "rust-toolchain.toml",
  "rust-toolchain",
  "setup-gaps.json",
  "build.rs",
  ".cargo/config.toml",
  ".cargo/config"
];

/**
 * One digest over everything the crate builds from: its manifests, lockfile,
 * toolchain, `src/`, its path dependencies' manifests and sources all the way
 * down (the Riptide runtime and macros among them), and the account snapshots
 * `[[sim.accounts]]` names. Program `.so` bytes and fork snapshots are not
 * here: the runtime records the bytes it actually loaded, and a fork cache is
 * written by the run itself. Each file is hashed under a posix label, sorted
 * by code point, and the list hashed as canonical JSON.
 */
export async function crateInputsSha256(crateDir: string): Promise<string> {
  return digest(await crateInputs(crateDir));
}

/**
 * The same digest without the lockfile, which the build may resolve. Equal
 * before and after a run means no one edited the crate while it was built and
 * run; the lockfile is checked on its own from the end of the build.
 */
export async function crateSourcesSha256(crateDir: string): Promise<string> {
  const inputs = await crateInputs(crateDir);
  inputs.delete("Cargo.lock");
  return digest(inputs);
}

function digest(inputs: Map<string, string>): string {
  const entries = [...inputs].sort(([left], [right]) => compareCodePoints(left, right));
  return sha256Hex(canonicalJson({ schema: CRATE_INPUTS_SCHEMA, files: entries }));
}

async function crateInputs(crateDir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const add = async (label: string, file: string) => {
    if (files.has(label)) return;
    try {
      files.set(label, sha256Hex(await readFile(file)));
    } catch {
      // Absent inputs are simply not part of the digest.
    }
  };
  for (const name of ROOT_FILES) await add(name, path.join(crateDir, name));
  for (const file of await listFiles(path.join(crateDir, "src"))) {
    await add(posix(path.relative(crateDir, file)), file);
  }

  // Path dependencies, and theirs, labelled by the chain of names that reaches
  // them so the labels are the same wherever the checkout lives.
  const visited = new Set<string>([path.resolve(crateDir)]);
  const queue: Array<{ label: string; dir: string }> = pathDependencies(
    await readTomlRecord(path.join(crateDir, "Cargo.toml")),
    crateDir
  ).map(([name, dir]) => ({ label: name, dir }));
  while (queue.length > 0) {
    const { label, dir } = queue.shift()!;
    if (visited.has(dir)) continue;
    visited.add(dir);
    await add(`dep:${label}/Cargo.toml`, path.join(dir, "Cargo.toml"));
    await add(`dep:${label}/build.rs`, path.join(dir, "build.rs"));
    for (const file of await listFiles(path.join(dir, "src"))) {
      await add(`dep:${label}/${posix(path.relative(dir, file))}`, file);
    }
    for (const [name, child] of pathDependencies(await readTomlRecord(path.join(dir, "Cargo.toml")), dir)) {
      queue.push({ label: `${label}>${name}`, dir: child });
    }
  }

  const sim = record(record(await readTomlRecord(path.join(crateDir, "Riptide.toml"))).sim);
  for (const entry of tableArray(sim.accounts)) {
    if (typeof entry.filename === "string") await add(`ref:${entry.filename}`, path.resolve(crateDir, entry.filename));
  }
  return files;
}

/** What a summary records about the run its surface was built from. */
export interface SummaryProvenance {
  schema_version: typeof RUN_PROVENANCE_SCHEMA;
  inputs_sha256: string;
  run_sha256: string;
  /** The programs the run loaded; null when the runtime that ran it did not record them. */
  programs: RunProgram[] | null;
  /** The account snapshot files the run loaded; null when its runtime did not record them. */
  snapshots: RunFile[] | null;
  /** The source files the run's binary was compiled from. */
  compiled: RunFile[] | null;
}

/** The account snapshot files a run recorded loading, or null from a runtime that did not record them. */
export function runSnapshots(runDoc: { snapshots?: unknown }): RunFile[] | null {
  return runFiles(runDoc.snapshots);
}

/** A recorded list of files, or null when it is not a list. */
export function runFiles(value: unknown): RunFile[] | null {
  if (!Array.isArray(value)) return null;
  return value
    .map(record)
    .filter((file): file is Record<string, unknown> & RunFile => typeof file.path === "string" && typeof file.sha256 === "string")
    .map((file) => ({ path: file.path, sha256: file.sha256 }));
}

/**
 * The first file a run loaded that no longer hashes as it did, as a path
 * under `crateDir`, or null. A recorded relative path is opened from the
 * crate's real directory without normalizing it, so `..` and symlinks resolve
 * as they did from the runtime's working directory.
 */
export async function changedRunFile(crateDir: string, files: readonly RunFile[]): Promise<string | null> {
  const realCrate = await realpath(crateDir).catch(() => crateDir);
  for (const file of files) {
    const opened = path.isAbsolute(file.path) ? file.path : `${realCrate}/${file.path}`;
    const bytes = await readFile(opened).catch(() => null);
    if (!bytes || sha256Hex(bytes) !== file.sha256) return path.resolve(crateDir, file.path);
  }
  return null;
}

/**
 * The programs a run recorded loading: empty when it loaded none from a `.so`
 * (a sim whose programs all come from fork snapshots), null from a runtime
 * that did not record them.
 */
export function runPrograms(runDoc: { programs?: unknown }): RunProgram[] | null {
  if (!Array.isArray(runDoc.programs)) return null;
  return runDoc.programs
    .map(record)
    .filter(
      (program): program is Record<string, unknown> & RunProgram =>
        typeof program.program_id === "string" && typeof program.path === "string" && typeof program.sha256 === "string"
    )
    .map((program) => ({ program_id: program.program_id, path: program.path, sha256: program.sha256 }));
}

/** sha256 of the crate's Cargo.lock, or null without one. */
export async function crateLockSha256(crateDir: string): Promise<string | null> {
  try {
    return sha256Hex(await readFile(path.join(crateDir, "Cargo.lock")));
  } catch {
    return null;
  }
}

/** The crate's `package.name`, or null. */
export async function cratePackageName(crateDir: string): Promise<string | null> {
  const name = record(record(await readTomlRecord(path.join(crateDir, "Cargo.toml"))).package).name;
  return typeof name === "string" && name.length > 0 ? name : null;
}

/** Read and shape-check `run-provenance.json` in `runDir`; null when absent or malformed. */
export async function readRunProvenance(runDir: string): Promise<RunProvenance | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path.join(runDir, RUN_PROVENANCE_FILE), "utf8"));
  } catch {
    return null;
  }
  const value = record(parsed);
  if (
    value.schema_version !== RUN_PROVENANCE_SCHEMA ||
    typeof value.run_sha256 !== "string" ||
    typeof value.crate !== "string" ||
    typeof value.inputs_sha256 !== "string" ||
    !Array.isArray(value.compiled)
  ) {
    return null;
  }
  return {
    schema_version: RUN_PROVENANCE_SCHEMA,
    run_sha256: value.run_sha256,
    crate: value.crate,
    package: typeof value.package === "string" ? value.package : null,
    inputs_sha256: value.inputs_sha256,
    compiled: runFiles(value.compiled) ?? []
  };
}

/**
 * Every file the compiler read to build the crate's binary in release, from
 * the dep-info cargo writes beside it: the sources of the crate and of its
 * path dependencies, including files pulled in by `include!`, `include_str!`
 * or `#[path]` from anywhere, and the files under a directory a build script
 * watches. Registry and git dependencies are pinned by Cargo.lock and not
 * listed. Cargo itself names the binary (an already-fresh build reports it),
 * so a configured target triple or default workspace
 * member is the one it used. Each file is hashed now, its path relative to
 * the crate's real directory; the reason instead when the list would be
 * incomplete or describe another build.
 */
export async function compiledSources(crateDir: string): Promise<{ files: RunFile[] } | { missing: string }> {
  const artifacts = await freshBinaries(crateDir);
  if (!artifacts) return { missing: "`cargo build --release --message-format=json` did not report the build" };
  if (artifacts.length !== 1) {
    return { missing: `cargo built ${artifacts.length} binaries, not the single one \`cargo run\` would pick` };
  }
  const { executable, srcPath } = artifacts[0]!;
  const depInfo = `${executable.replace(/\.exe$/i, "")}.d`;
  let text: string;
  try {
    text = await readFile(depInfo, "utf8");
  } catch {
    return { missing: `cargo wrote no dep-info at ${depInfo}` };
  }
  const prerequisites = parseDepInfo(text);
  const relative = prerequisites.find((prerequisite) => !path.isAbsolute(prerequisite));
  if (relative !== undefined) {
    return { missing: `${depInfo} lists ${relative} relative to a base directory (build.dep-info-basedir), not as an absolute path` };
  }
  const entry = await realpath(srcPath).catch(() => srcPath);
  const real = await Promise.all(prerequisites.map((prerequisite) => realpath(prerequisite).catch(() => prerequisite)));
  if (!real.includes(entry)) {
    // A same-named crate built into a shared target directory: cargo took
    // its binary as fresh, and the dep-info describes that crate.
    return { missing: `${depInfo} does not list ${srcPath}, so it describes another crate's build (a target directory shared with a same-named crate?)` };
  }
  const realCrate = await realpath(crateDir).catch(() => crateDir);
  const files: RunFile[] = [];
  for (const prerequisite of prerequisites) {
    const kind = await stat(prerequisite).catch(() => null);
    if (!kind) return { missing: `${prerequisite}, which the build read, is gone` };
    // A directory a build script watches stands for every file under it.
    const found = kind.isDirectory() ? await listFiles(prerequisite) : [prerequisite];
    for (const file of found) {
      const bytes = await readFile(file).catch(() => null);
      if (!bytes) return { missing: `${file}, which the build read, cannot be read` };
      files.push({ path: posix(path.relative(realCrate, file)), sha256: sha256Hex(bytes) });
    }
  }
  files.sort((left, right) => compareCodePoints(left.path, right.path));
  return { files: files.filter((file, index) => index === 0 || file.path !== files[index - 1]!.path) };
}

/** Where cargo, run in `root`, puts what it builds; null when it cannot say. */
function cargoTargetDir(root: string): string | null {
  const metadata = spawnSync("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024
  });
  if (metadata.status === 0) {
    try {
      const dir = (JSON.parse(metadata.stdout) as { target_directory?: unknown }).target_directory;
      if (typeof dir === "string") return path.resolve(dir);
    } catch {
      return null;
    }
  }
  // No manifest to ask about: the variable is all there is to read.
  const variable = process.env.CARGO_TARGET_DIR;
  return variable ? path.resolve(root, variable) : null;
}

/**
 * The environment of every cargo command on a sim crate: a target folder no
 * other crate builds into. Projects give their sim crates the same name, and in
 * a folder shared through `CARGO_TARGET_DIR` or a cargo config, cargo takes
 * another project's binary as fresh and runs it. A shared folder stays where
 * the artifacts go (the crate's own may be read-only), in a subfolder named
 * after the crate's path. `build-dir` holds what cargo judges freshness by, so
 * it is set too.
 */
export function simCargoEnv(crateDir: string): NodeJS.ProcessEnv {
  let crate = path.resolve(crateDir);
  try {
    crate = realpathSync(crate);
  } catch {
    // A crate that is not there: cargo says so.
  }
  const own = path.join(crate, "target");
  const configured = cargoTargetDir(crate) ?? own;
  // A target/ that links elsewhere can be another crate's too.
  let linked = false;
  try {
    linked = realpathSync(own) !== own;
  } catch {
    // Not built yet.
  }
  const target = configured === own && !linked ? own : path.join(configured, `riptide-sim-${sha256Hex(Buffer.from(crate)).slice(0, 16)}`);
  return { ...process.env, CARGO_TARGET_DIR: target, CARGO_BUILD_BUILD_DIR: target };
}

/** The binaries an already-fresh release build of the crate reports, with each one's entry point. */
function freshBinaries(crateDir: string): Promise<Array<{ executable: string; srcPath: string }> | null> {
  return new Promise((resolve) => {
    execFile(
      "cargo",
      ["build", "--release", "--quiet", "--message-format=json"],
      { cwd: crateDir, env: simCargoEnv(crateDir), maxBuffer: 256 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return resolve(null);
        const binaries: Array<{ executable: string; srcPath: string }> = [];
        for (const line of stdout.split("\n")) {
          let message: Record<string, unknown>;
          try {
            message = record(JSON.parse(line));
          } catch {
            continue;
          }
          const target = record(message.target);
          if (
            message.reason === "compiler-artifact" &&
            typeof message.executable === "string" &&
            Array.isArray(target.kind) &&
            target.kind.includes("bin") &&
            typeof target.src_path === "string"
          ) {
            binaries.push({ executable: message.executable, srcPath: target.src_path });
          }
        }
        resolve(binaries);
      }
    );
  });
}

/** The prerequisites of a make-style dep-info file's first rule, unescaped. */
export function parseDepInfo(text: string): string[] {
  const rule = text.replace(/\\\r?\n/g, " ").split(/\r?\n/)[0] ?? "";
  const colon = rule.search(/: |:$/);
  if (colon < 0) return [];
  const prerequisites: string[] = [];
  let current = "";
  const body = rule.slice(colon + 1);
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (char === "\\" && (body[index + 1] === " " || body[index + 1] === "\\")) {
      current += body[index + 1];
      index += 1;
    } else if (char === " ") {
      if (current) prerequisites.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current) prerequisites.push(current);
  return prerequisites;
}


export function posix(relative: string): string {
  return relative.split(path.sep).join("/");
}

function pathDependencies(manifest: Record<string, unknown>, crateDir: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  for (const table of ["dependencies", "build-dependencies"]) {
    for (const [name, spec] of Object.entries(record(manifest[table]))) {
      const dependencyPath = record(spec).path;
      if (typeof dependencyPath === "string") found.push([name, path.resolve(crateDir, dependencyPath)]);
    }
  }
  return found;
}

async function listFiles(dir: string, maxDepth = 32): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  // Directories already walked, by real path: a symlink back up the tree is walked once.
  const seen = new Set<string>();
  const walk = async (current: string, depth: number) => {
    const real = await realpath(current).catch(() => current);
    if (seen.has(real)) return;
    seen.add(real);
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      // A symlinked source file or module directory is compiled like any other.
      const kind = entry.isSymbolicLink() ? await stat(child).catch(() => null) : entry;
      if (!kind) continue;
      if (kind.isDirectory()) {
        if (depth > 1) await walk(child, depth - 1);
      } else if (kind.isFile()) {
        found.push(child);
      }
    }
  };
  await walk(dir, maxDepth);
  return found;
}

async function readTomlRecord(file: string): Promise<Record<string, unknown>> {
  try {
    return record(parseToml(await readFile(file, "utf8"), file));
  } catch {
    return {};
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function tableArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.map(record) : [];
}
