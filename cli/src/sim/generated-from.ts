// `.riptide/sim/generated-from.json`: what a sim crate was generated from. The
// executor, the semantic checks and a recipe's genesis are all derived from
// the adapter and the program's IDL, so a crate run after either changed
// tests something other than what the adapter now says. `sim generate` and
// `sim refresh` record the fingerprint; `sim run` recomputes it.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { loadAdapter } from "../adapter/resolve.js";
import { resolveRuntimePath, type Adapter } from "../schemas/adapter.js";
import { cliPackageVersion } from "../version.js";

export const GENERATED_FROM_FILE = "generated-from.json";
const SCHEMA = "generated-from.v1";

interface GeneratedFrom {
  schema_version: typeof SCHEMA;
  /** The adapter, relative to the crate, so a cloned repo still finds it. */
  adapter: string;
  fingerprint: string;
  /** The adapter's personas that can send an action: a weight or trigger boost above 0. */
  acting_personas: string[];
}

/** sha256 over the parsed adapter, the IDL's bytes and the generator's version. */
export async function generationFingerprint(adapter: Adapter, adapterPath: string): Promise<string> {
  const idl = adapter.idl_path ? await readFile(resolveRuntimePath(adapter.idl_path, adapterPath)) : Buffer.alloc(0);
  return createHash("sha256")
    .update(canonicalJson({ generator: cliPackageVersion(), adapter }))
    .update("\0")
    .update(idl)
    .digest("hex");
}

export async function writeGeneratedFrom(
  crateDir: string,
  adapterPath: string,
  adapter: Adapter,
  fingerprint: string
): Promise<void> {
  const record: GeneratedFrom = {
    schema_version: SCHEMA,
    adapter: path.relative(crateDir, adapterPath).split(path.sep).join("/"),
    fingerprint,
    acting_personas: actingPersonas(adapter)
  };
  await writeFile(path.join(crateDir, GENERATED_FROM_FILE), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

/**
 * Why the crate at `crateDir` no longer matches what it was generated from, if
 * it does not. A crate generated before this record existed is not checked.
 */
export async function staleGeneration(
  crateDir: string,
  simPath: string,
  cwd: string
): Promise<{ code: string; message: string; next: string } | undefined> {
  const file = path.join(crateDir, GENERATED_FROM_FILE);
  if (!existsSync(file)) return undefined;
  const record = JSON.parse(await readFile(file, "utf8")) as GeneratedFrom;
  const adapterPath = path.resolve(crateDir, record.adapter);
  const refresh = `riptide sim refresh --adapter ${path.relative(cwd, adapterPath) || adapterPath} --dir ${simPath} --json`;
  const loaded = await loadAdapter(adapterPath, { cwd: crateDir });
  if (!loaded.ok) {
    return {
      code: "sim_generated_stale",
      message: `the adapter this crate was generated from, ${record.adapter}, no longer loads, so the crate may not test what it says`,
      next: `repair or restore the adapter, then run \`${refresh}\``
    };
  }
  let current: string;
  try {
    current = await generationFingerprint(loaded.value.adapter, loaded.value.resolved.path);
  } catch (error) {
    return {
      code: "sim_generated_stale",
      message: `the IDL this crate was generated from cannot be read: ${error instanceof Error ? error.message : String(error)}`,
      next: `rebuild the program's IDL, then run \`${refresh}\``
    };
  }
  if (current === record.fingerprint) return undefined;
  return {
    code: "sim_generated_stale",
    message: `the adapter ${record.adapter}, the program's IDL or the Engine changed since this crate was generated, so its actions, checks and setup may no longer be the adapter's`,
    next: `run \`${refresh}\`, then rerun`
  };
}

/** The personas of `adapter` that can send an action. */
export function actingPersonas(adapter: Adapter): string[] {
  return Object.entries(adapter.personas ?? {})
    .filter(
      ([, persona]) =>
        Object.values(persona.action_weights).some((weight) => weight > 0) ||
        persona.triggers.some((trigger) => trigger.weight_boost > 0)
    )
    .map(([id]) => id);
}

/** The acting personas the crate at `crateDir` was generated with, or null when it has no record. */
export async function generatedActingPersonas(crateDir: string): Promise<string[] | null> {
  const file = path.join(crateDir, GENERATED_FROM_FILE);
  if (!existsSync(file)) return null;
  const record = JSON.parse(await readFile(file, "utf8")) as Partial<GeneratedFrom>;
  return Array.isArray(record.acting_personas) ? record.acting_personas : null;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner
  );
}
