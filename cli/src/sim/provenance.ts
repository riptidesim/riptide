// What a run came from: the sim crate and the inputs it was built and run
// with. `sim run --out` writes it beside the run, `sim surface` checks it and
// carries it into the summary, and readiness counts a surface only while the
// crate still hashes the same.
//
// This checks local freshness and consistency, not authenticity: whoever can
// rewrite the artifacts can recompute every digest.

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { compareCodePoints } from "../compare.js";
import { canonicalJson, sha256Hex } from "../state-pack/json.js";
import { parseToml } from "../toml.js";

export const RUN_PROVENANCE_FILE = "run-provenance.json";
export const RUN_PROVENANCE_SCHEMA = "riptide-run-provenance.v1";
export const CRATE_INPUTS_SCHEMA = "riptide-crate-inputs.v1";

export interface RunProgram {
  program_id: string;
  /** Relative to the sim crate. */
  path: string;
  sha256: string;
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
 * One digest over everything the crate builds and runs from: its manifests,
 * lockfile, toolchain, `src/`, its path dependencies' manifests and sources
 * (the Riptide runtime and macros among them), the account snapshots and
 * fork caches `Riptide.toml` loads. Program `.so` bytes are not here: the
 * runner records the bytes it actually loaded. Each file is hashed under a
 * posix label, sorted by code point, and the list hashed as canonical JSON.
 */
export async function crateInputsSha256(crateDir: string): Promise<string> {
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
  for (const file of await listFiles(path.join(crateDir, "fork-cache"))) {
    await add(posix(path.relative(crateDir, file)), file);
  }

  const manifest = await readTomlRecord(path.join(crateDir, "Cargo.toml"));
  for (const [name, dir] of pathDependencies(manifest, crateDir)) {
    await add(`dep:${name}/Cargo.toml`, path.join(dir, "Cargo.toml"));
    await add(`dep:${name}/build.rs`, path.join(dir, "build.rs"));
    for (const file of await listFiles(path.join(dir, "src"))) {
      await add(`dep:${name}/${posix(path.relative(dir, file))}`, file);
    }
  }

  const sim = record(record(await readTomlRecord(path.join(crateDir, "Riptide.toml"))).sim);
  for (const entry of tableArray(sim.accounts)) {
    if (typeof entry.filename === "string") await add(`ref:${entry.filename}`, path.resolve(crateDir, entry.filename));
  }
  for (const entry of tableArray(sim.fork)) {
    if (typeof entry.filename !== "string") continue;
    // A forked upgradeable program's program-data snapshot sits beside it.
    const dir = path.dirname(path.resolve(crateDir, entry.filename));
    for (const file of await listFiles(dir, 1)) {
      if (file.endsWith(".json")) await add(`ref:${posix(path.relative(crateDir, file))}`, file);
    }
  }

  const entries = [...files].sort(([left], [right]) => compareCodePoints(left, right));
  return sha256Hex(canonicalJson({ schema: CRATE_INPUTS_SCHEMA, files: entries }));
}

/** What a summary records about the run its surface was built from. */
export interface SummaryProvenance {
  schema_version: typeof RUN_PROVENANCE_SCHEMA;
  inputs_sha256: string;
  run_sha256: string;
  /** The programs the run loaded; empty when the runtime that ran it did not record them. */
  programs: RunProgram[];
}

/** The programs a run recorded loading, or none from a runtime that did not record them. */
export function runPrograms(runDoc: { programs?: unknown }): RunProgram[] {
  if (!Array.isArray(runDoc.programs)) return [];
  return runDoc.programs
    .map(record)
    .filter(
      (program): program is Record<string, unknown> & RunProgram =>
        typeof program.program_id === "string" && typeof program.path === "string" && typeof program.sha256 === "string"
    )
    .map((program) => ({ program_id: program.program_id, path: program.path, sha256: program.sha256 }));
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
    typeof value.inputs_sha256 !== "string"
  ) {
    return null;
  }
  return {
    schema_version: RUN_PROVENANCE_SCHEMA,
    run_sha256: value.run_sha256,
    crate: value.crate,
    package: typeof value.package === "string" ? value.package : null,
    inputs_sha256: value.inputs_sha256
  };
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
  const walk = async (current: string, depth: number) => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth > 1 && entry.name !== "target") await walk(child, depth - 1);
      } else if (entry.isFile()) {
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
