// Which accounts each instruction creates, read from Anchor source.
//
// An Anchor IDL does not say that an instruction creates an account (`init`,
// `init_if_needed`); the `#[derive(Accounts)]` struct does. Setup gaps need it:
// an account a mapped instruction creates must not be pre-created at tick 0
// (the program's own create would then fail), and one an unmapped instruction
// creates is best set up by calling that instruction. Parsing is lexical and
// conservative: whatever it cannot read yields no entry, which leaves setup
// gaps as they would be without source.

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

/** Per instruction name, the accounts its Anchor accounts struct creates. */
export type CreatedAccounts = ReadonlyMap<string, ReadonlySet<string>>;

export function accountsCreatedByInstruction(sources: readonly string[]): Map<string, Set<string>> {
  const code = sources.map(stripComments);
  const createdByStruct = new Map<string, Set<string>>();
  for (const source of code) {
    for (const [struct, fields] of accountsStructs(source)) createdByStruct.set(struct, fields);
  }
  const created = new Map<string, Set<string>>();
  for (const source of code) {
    for (const [instruction, struct] of instructionContexts(source)) {
      const fields = createdByStruct.get(struct);
      if (!fields || fields.size === 0) continue;
      const entry = created.get(instruction) ?? new Set<string>();
      for (const field of fields) entry.add(field);
      created.set(instruction, entry);
    }
  }
  return created;
}

/**
 * Reads the Anchor workspace that holds `idlPath` (the nearest Anchor.toml
 * above it) and returns what each instruction creates. Empty when there is no
 * Anchor workspace or no readable source.
 */
export async function readAnchorCreatedAccounts(idlPath: string): Promise<Map<string, Set<string>>> {
  const root = anchorRoot(path.dirname(path.resolve(idlPath)));
  if (!root) return new Map();
  const files = await rustFiles(path.join(root, "programs"));
  const sources = await Promise.all(files.map((file) => readFile(file, "utf8").catch(() => "")));
  return accountsCreatedByInstruction(sources);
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

/** `#[derive(Accounts)] pub struct Name` → the fields whose `#[account(...)]` creates them. */
function accountsStructs(source: string): Map<string, Set<string>> {
  const structs = new Map<string, Set<string>>();
  const header = /#\[derive\(([^)]*)\)\][\s\S]*?\bpub\s+struct\s+(\w+)/g;
  for (let match = header.exec(source); match; match = header.exec(source)) {
    if (!/\bAccounts\b/.test(match[1]!)) continue;
    const open = source.indexOf("{", header.lastIndex);
    if (open < 0) continue;
    const close = matching(source, open, "{", "}");
    if (close < 0) continue;
    structs.set(match[2]!, createdFields(source.slice(open + 1, close)));
  }
  return structs;
}

function createdFields(body: string): Set<string> {
  const created = new Set<string>();
  const attribute = /#\[account\(/g;
  for (let match = attribute.exec(body); match; match = attribute.exec(body)) {
    const open = match.index + match[0].length - 1;
    const close = matching(body, open, "(", ")");
    if (close < 0) break;
    const field = /^\)\]\s*(?:#\[[^\]]*\]\s*)*pub\s+(\w+)\s*:/.exec(body.slice(close));
    if (field && topLevelItems(body.slice(open + 1, close)).some((item) => item === "init" || item === "init_if_needed")) {
      created.add(field[1]!);
    }
    attribute.lastIndex = close;
  }
  return created;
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

function topLevelItems(text: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if ("([{".includes(char)) depth += 1;
    else if (")]}".includes(char)) depth -= 1;
    else if (char === "," && depth === 0) {
      items.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  items.push(text.slice(start).trim());
  return items;
}
