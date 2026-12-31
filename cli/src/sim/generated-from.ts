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
import { loadGenericIdl } from "./idl.js";
import { generatedInvariants } from "./render-invariants.js";
import { anyPriceCalls, type AnyPriceCall } from "./slippage-limits.js";

export const GENERATED_FROM_FILE = "generated-from.json";
const SCHEMA = "generated-from.v1";

interface GeneratedFrom {
  schema_version: typeof SCHEMA;
  /** The adapter, relative to the crate, so a cloned repo still finds it. */
  adapter: string;
  fingerprint: string;
  /**
   * sha256 over the parsed adapter and the IDL's bytes alone: what an
   * Assessment of a run checks, so upgrading the Engine does not void it.
   */
  inputs_fingerprint?: string;
  /** The adapter's personas that can send an action: a weight or trigger boost above 0. */
  acting_personas: string[];
  /** The instructions the executor sends with a slippage limit of 0. */
  any_price?: AnyPriceCall[];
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

/** sha256 over the parsed adapter and the IDL's bytes, without the generator's version. */
async function inputsFingerprint(adapter: Adapter, adapterPath: string): Promise<string> {
  const idl = adapter.idl_path ? await readFile(resolveRuntimePath(adapter.idl_path, adapterPath)) : Buffer.alloc(0);
  return createHash("sha256").update(canonicalJson({ adapter })).update("\0").update(idl).digest("hex");
}

/**
 * Why the adapter or IDL the crate at `crateDir` was generated from no longer
 * matches it, if it does not: a run of the crate then tested something other
 * than what the adapter now says. A crate whose record predates
 * `inputs_fingerprint` is not checked.
 */
export async function changedGenerationInputs(
  crateDir: string
): Promise<{ reason: string; adapter: string } | undefined> {
  const file = path.join(crateDir, GENERATED_FROM_FILE);
  if (!existsSync(file)) return undefined;
  const record = JSON.parse(await readFile(file, "utf8")) as Partial<GeneratedFrom>;
  if (typeof record.inputs_fingerprint !== "string" || typeof record.adapter !== "string") return undefined;
  const loaded = await loadAdapter(path.resolve(crateDir, record.adapter), { cwd: crateDir });
  const adapter = record.adapter;
  if (!loaded.ok) return { reason: "it no longer loads", adapter };
  let current: string;
  try {
    current = await inputsFingerprint(loaded.value.adapter, loaded.value.resolved.path);
  } catch {
    return { reason: "the IDL it names cannot be read", adapter };
  }
  return current === record.inputs_fingerprint
    ? undefined
    : { reason: "it or the program's IDL changed after the crate was generated", adapter };
}

/**
 * The invariants the crate's generated semantic check judges, or null when
 * that cannot be told: the crate has no record of its adapter, or the adapter
 * or IDL changed since.
 */
export async function crateInvariants(crateDir: string): Promise<string[] | null> {
  const file = path.join(crateDir, GENERATED_FROM_FILE);
  if (!existsSync(file)) return null;
  const record = JSON.parse(await readFile(file, "utf8")) as Partial<GeneratedFrom>;
  if (typeof record.inputs_fingerprint !== "string" || (await changedGenerationInputs(crateDir)) !== undefined) return null;
  const source = await generatedAdapter(crateDir);
  if (!source?.adapter.idl_path) return null;
  return generatedInvariants(source.adapter, await loadGenericIdl(resolveRuntimePath(source.adapter.idl_path, source.path)));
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
    inputs_fingerprint: await inputsFingerprint(adapter, adapterPath),
    acting_personas: actingPersonas(adapter),
    any_price: adapter.idl_path ? anyPriceCalls(adapter, await loadGenericIdl(resolveRuntimePath(adapter.idl_path, adapterPath))) : []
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

/** The adapter the crate at `crateDir` was generated from, with its path, or null when it has no record or no longer loads. */
export async function generatedAdapter(crateDir: string): Promise<{ adapter: Adapter; path: string } | null> {
  const file = path.join(crateDir, GENERATED_FROM_FILE);
  if (!existsSync(file)) return null;
  const record = JSON.parse(await readFile(file, "utf8")) as Partial<GeneratedFrom>;
  if (typeof record.adapter !== "string") return null;
  const loaded = await loadAdapter(path.resolve(crateDir, record.adapter), { cwd: crateDir });
  return loaded.ok ? { adapter: loaded.value.adapter, path: loaded.value.resolved.path } : null;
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

/**
 * The instructions the crate at `crateDir` sends at any price, or null when its
 * record does not say. The list describes the crate as generated, so it stands
 * when the adapter or the IDL has changed since. One that does not name the
 * personas cannot be matched to what a run sent, so it does not say either.
 */
export async function generatedAnyPrice(crateDir: string): Promise<AnyPriceCall[] | null> {
  const file = path.join(crateDir, GENERATED_FROM_FILE);
  if (!existsSync(file)) return null;
  const record = JSON.parse(await readFile(file, "utf8")) as Partial<GeneratedFrom>;
  return Array.isArray(record.any_price) && record.any_price.every((call) => Array.isArray(call.personas)) ? record.any_price : null;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner
  );
}
