// A run written by a test, given the provenance `sim run --out` would write
// beside it, so `sim surface` accepts it as the crate's own.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "../src/state-pack/json.js";
import {
  crateInputsSha256,
  cratePackageName,
  posix,
  RUN_PROVENANCE_FILE,
  RUN_PROVENANCE_SCHEMA,
  type RunFile,
  type RunProvenance
} from "../src/sim/provenance.js";

export async function proveRun(runDir: string, crateDir: string, options: { asWritten?: boolean; compiled?: RunFile[] } = {}): Promise<void> {
  // A current runtime records what it loaded; a stand-in run that loaded nothing records it as none.
  const runFile = path.join(runDir, "guided-sim-run.json");
  const run = JSON.parse(await readFile(runFile, "utf8")) as Record<string, unknown>;
  if (!options.asWritten && (!("programs" in run) || !("snapshots" in run))) {
    await writeFile(runFile, `${JSON.stringify({ programs: [], snapshots: [], ...run }, null, 2)}\n`, "utf8");
  }
  const provenance: RunProvenance = {
    schema_version: RUN_PROVENANCE_SCHEMA,
    run_sha256: sha256Hex(await readFile(runFile)),
    crate: posix(path.relative(runDir, crateDir)) || ".",
    package: await cratePackageName(crateDir),
    inputs_sha256: await crateInputsSha256(crateDir),
    compiled: options.compiled ?? []
  };
  await writeFile(path.join(runDir, RUN_PROVENANCE_FILE), `${JSON.stringify(provenance, null, 2)}\n`, "utf8");
}
