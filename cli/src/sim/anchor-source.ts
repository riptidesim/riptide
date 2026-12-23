// Per-instruction account facts read from Anchor source.
//
// An Anchor IDL does not say that an instruction creates an account (`init`,
// `init_if_needed`), nor that an account is a token mint or token account; the
// `#[derive(Accounts)]` struct does. Setup gaps need both: an account a mapped
// instruction creates must not be pre-created at tick 0 (the program's own
// create would then fail), one an unmapped instruction creates is best set up by
// calling that instruction, and a mint or token account nothing creates is made
// with the runtime's SPL helpers. Parsing is lexical and conservative: whatever
// it cannot read yields no entry, which leaves setup gaps as they would be
// without source.

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseToml } from "../toml.js";

export type AnchorTokenFacts =
  | { kind: "mint" }
  | { kind: "token_account"; mint?: string; authority?: string; associated: boolean };

export interface AnchorAccountField {
  name: string;
  /** `init` or `init_if_needed`: the instruction creates the account. */
  creates: boolean;
  token?: AnchorTokenFacts;
}

export interface AnchorProgramFacts {
  /** Per instruction name, its accounts struct's fields. */
  instructions: ReadonlyMap<string, readonly AnchorAccountField[]>;
}

export const NO_ANCHOR_FACTS: AnchorProgramFacts = { instructions: new Map() };

/**
 * `instructions` are the names the IDL declares: a function taking a
 * `Context<T>` is an instruction only under one of those names, so a helper
 * the instruction delegates to (`save_offer(ctx)`, every module's
 * `handler(ctx)`) is never read as one.
 */
export function readAnchorFacts(sources: readonly string[], instructions: readonly string[]): AnchorProgramFacts {
  const declared = new Set(instructions.map(instructionKey));
  const code = sources.map(stripComments);
  const structs = new Map<string, AnchorAccountField[]>();
  for (const source of code) {
    for (const [name, fields] of accountsStructs(source)) structs.set(name, fields);
  }
  const read = new Map<string, AnchorAccountField[]>();
  for (const source of code) {
    for (const [instruction, struct] of instructionContexts(source)) {
      if (!declared.has(instructionKey(instruction))) continue;
      const fields = structs.get(struct);
      if (fields) read.set(instruction, fields);
    }
  }
  return { instructions: read };
}

/** `make_offer` in Rust is `make_offer` or `makeOffer` in an IDL. */
function instructionKey(name: string): string {
  return name.replace(/[-_]/g, "").toLowerCase();
}

/** Per instruction, the accounts it creates. */
export function accountsCreatedByInstruction(facts: AnchorProgramFacts): Map<string, Set<string>> {
  const created = new Map<string, Set<string>>();
  for (const [instruction, fields] of facts.instructions) {
    const names = fields.filter((field) => field.creates).map((field) => field.name);
    if (names.length > 0) created.set(instruction, new Set(names));
  }
  return created;
}

/**
 * Reads the Anchor workspace that holds `idlPath` (the nearest Anchor.toml
 * above it). Empty when there is no Anchor workspace or no readable source.
 */
export async function readAnchorProgramFacts(idlPath: string): Promise<AnchorProgramFacts> {
  const root = anchorRoot(path.dirname(path.resolve(idlPath)));
  if (!root) return NO_ANCHOR_FACTS;
  const instructions = await idlInstructionNames(idlPath);
  if (instructions.length === 0) return NO_ANCHOR_FACTS;
  const program = await targetProgramDir(root, await idlProgramName(idlPath));
  if (!program) return NO_ANCHOR_FACTS;
  const files = await rustFiles(program);
  return readAnchorFacts(
    await Promise.all(files.map((file) => readFile(file, "utf8").catch(() => ""))),
    instructions
  );
}

async function idlProgramName(idlPath: string): Promise<string | undefined> {
  try {
    const idl = JSON.parse(await readFile(idlPath, "utf8")) as { name?: unknown; metadata?: { name?: unknown } };
    const name = idl.metadata?.name ?? idl.name;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The program crate under `programs/` the IDL describes: the one whose package
 * or lib name (or, without a Cargo.toml, directory name) is the IDL's program
 * name, `-` and `_` alike. A workspace with one program uses it. Otherwise
 * `undefined`: two programs can each declare an `Initialize` struct, and facts
 * read from the wrong one would name the wrong creator.
 */
async function targetProgramDir(root: string, programName: string | undefined): Promise<string | undefined> {
  const programsDir = path.join(root, "programs");
  let entries;
  try {
    entries = (await readdir(programsDir, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  } catch {
    return undefined;
  }
  const dirs = entries.map((entry) => path.join(programsDir, entry.name));
  if (programName) {
    const wanted = crateKey(programName);
    const matches = [];
    for (const dir of dirs) {
      const names = (await crateNames(path.join(dir, "Cargo.toml"))) ?? [path.basename(dir)];
      if (names.some((name) => crateKey(name) === wanted)) matches.push(dir);
    }
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return undefined;
  }
  return dirs.length === 1 ? dirs[0] : undefined;
}

/**
 * The crate's `package.name` and `lib.name`, the names its program is built
 * under; other `name` keys (examples, binaries, dependencies) are not the
 * program. Null when there is no readable manifest.
 */
async function crateNames(manifest: string): Promise<string[] | null> {
  let raw: string;
  try {
    raw = await readFile(manifest, "utf8");
  } catch {
    return null;
  }
  let doc: unknown;
  try {
    doc = parseToml(raw, manifest);
  } catch {
    return null;
  }
  const table = (value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const root = table(doc);
  return [table(root.package).name, table(root.lib).name].filter(
    (name): name is string => typeof name === "string" && name.length > 0
  );
}

function crateKey(name: string): string {
  return name.replace(/-/g, "_").toLowerCase();
}

async function idlInstructionNames(idlPath: string): Promise<string[]> {
  try {
    const idl = JSON.parse(await readFile(idlPath, "utf8")) as { instructions?: Array<{ name?: unknown }> };
    return (idl.instructions ?? []).flatMap((instruction) =>
      typeof instruction.name === "string" ? [instruction.name] : []
    );
  } catch {
    return [];
  }
}

function anchorRoot(start: string): string | undefined {
  let dir = start;
  for (;;) {
    if (existsSync(path.join(dir, "Anchor.toml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

async function rustFiles(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "target" ? [] : rustFiles(full);
      return entry.name.endsWith(".rs") ? [full] : [];
    })
  );
  return nested.flat().sort();
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
}

/** `#[derive(Accounts)] pub struct Name { ... }` → its fields. */
function accountsStructs(source: string): Map<string, AnchorAccountField[]> {
  const structs = new Map<string, AnchorAccountField[]>();
  const header = /#\[derive\(([^)]*)\)\][\s\S]*?\bpub\s+struct\s+(\w+)/g;
  for (let match = header.exec(source); match; match = header.exec(source)) {
    if (!/\bAccounts\b/.test(match[1]!)) continue;
    const open = source.indexOf("{", header.lastIndex);
    if (open < 0) continue;
    const close = matching(source, open, "{", "}");
    if (close < 0) continue;
    structs.set(match[2]!, topLevelItems(source.slice(open + 1, close), true).flatMap(structField));
  }
  return structs;
}

function structField(item: string): AnchorAccountField[] {
  const declaration = /\bpub\s+(\w+)\s*:\s*([\s\S]+)$/.exec(item);
  if (!declaration) return [];
  const constraints: string[] = [];
  const attribute = /#\[account\(/g;
  for (let match = attribute.exec(item); match; match = attribute.exec(item)) {
    const open = match.index + match[0].length - 1;
    const close = matching(item, open, "(", ")");
    if (close < 0) break;
    constraints.push(...topLevelItems(item.slice(open + 1, close), false));
    attribute.lastIndex = close;
  }
  const creates = constraints.some((constraint) => constraint === "init" || constraint === "init_if_needed");
  const token = tokenFacts(declaration[2]!, constraints);
  return [{ name: declaration[1]!, creates, ...(token ? { token } : {}) }];
}

function tokenFacts(type: string, constraints: string[]): AnchorTokenFacts | undefined {
  if (/\bMint\b/.test(type)) return { kind: "mint" };
  if (!/\bTokenAccount\b/.test(type)) return undefined;
  const value = (key: string): string | undefined => {
    for (const constraint of constraints) {
      const match = new RegExp(`^${key}\\s*=\\s*([\\s\\S]+)$`).exec(constraint);
      if (match) return match[1]!.trim();
    }
    return undefined;
  };
  const mint = value("associated_token::mint") ?? value("token::mint");
  const authority = value("associated_token::authority") ?? value("token::authority");
  return {
    kind: "token_account",
    ...(mint ? { mint } : {}),
    ...(authority ? { authority } : {}),
    associated: constraints.some((constraint) => constraint.startsWith("associated_token::"))
  };
}

/** `fn name(ctx: Context<..., Struct<'info>>` → [name, Struct]. */
function instructionContexts(source: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  const fn = /\bfn\s+(\w+)\s*(?:<[^>]*>)?\s*\(\s*\w+\s*:\s*Context\s*</g;
  for (let match = fn.exec(source); match; match = fn.exec(source)) {
    const open = fn.lastIndex - 1;
    const close = matching(source, open, "<", ">");
    if (close < 0) continue;
    const types = source.slice(open + 1, close).match(/\b[A-Z]\w*/g);
    if (types) found.push([match[1]!, types[types.length - 1]!]);
  }
  return found;
}

function matching(text: string, open: number, opener: string, closer: string): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === opener) depth += 1;
    else if (text[index] === closer && --depth === 0) return index;
  }
  return -1;
}

/**
 * Splits at commas outside brackets. With `angles`, generic `<...>` nests too
 * (struct fields such as `Account<'info, Mint>`), counted only outside
 * brackets so a `>=` inside a constraint cannot unbalance it.
 */
function topLevelItems(text: string, angles: boolean): string[] {
  const items: string[] = [];
  let depth = 0;
  let angle = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
    else if (angles && depth === 0 && char === "<") angle += 1;
    else if (angles && depth === 0 && char === ">") angle -= 1;
    else if (char === "," && depth === 0 && angle === 0) {
      items.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  const last = text.slice(start).trim();
  if (last.length > 0) items.push(last);
  return items;
}
