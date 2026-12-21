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
  type RunProvenance
} from "../src/sim/provenance.js";

export async function proveRun(runDir: string, crateDir: string): Promise<void> {
  const provenance: RunProvenance = {
    schema_version: RUN_PROVENANCE_SCHEMA,
    run_sha256: sha256Hex(await readFile(path.join(runDir, "guided-sim-run.json"))),
    crate: posix(path.relative(runDir, crateDir)) || ".",
    package: await cratePackageName(crateDir),
    inputs_sha256: await crateInputsSha256(crateDir)
  };
  await writeFile(path.join(runDir, RUN_PROVENANCE_FILE), `${JSON.stringify(provenance, null, 2)}\n`, "utf8");
}
