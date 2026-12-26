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
import { flattenAccountNodes, resolveAccountPath, type AccountNode, type FlatAccount } from "./instruction-accounts.js";

export type AnchorTokenFacts =
  | { kind: "mint" }
  | { kind: "token_account"; mint?: string; authority?: string; associated: boolean };

export interface AnchorAccountField {
  /** As in the instruction's flat account list: nested groups are flattened (instruction-accounts.ts). */
  name: string;
  /** `init` or `init_if_needed`: the instruction creates the account. */
  creates: boolean;
  /** `init`, which fails when the account exists. */
  createsOnce: boolean;
  token?: AnchorTokenFacts;
  /** The expressions inside `seeds = [...]`, as written. */
  seeds?: string;
  /** What the field's Rust type says the account is. */
  holds: AnchorHolds;
}

export type AnchorHolds =
  /** `Account<'info, T>` or `AccountLoader<'info, T>`. */
  | { kind: "data"; type: string }
  /** `Program<'info, T>`, or `Interface<'info, T>` with several programs behind it. */
  | { kind: "program"; type: string; oneOf: boolean }
  | { kind: "token" }
  | { kind: "signer" }
  | { kind: "wallet" }
  /** `UncheckedAccount`, `AccountInfo`, or a type this reader does not know. */
  | { kind: "unchecked" };

/**
 * Two keys the program requires to be equal (or accepts, where a constraint
 * lists alternatives), as dotted paths: an account's own
 * address (`owner`) or a key it stores (`position.owner`). From `has_one`,
 * `address`, `constraint = a == b`, and token `authority` and `mint`.
 */
export type AnchorTie = readonly [string, string];

/** A constraint this reader could not turn into a tie. */
export interface UnreadConstraint {
  text: string;
  /** The account it is on and the names in it, to see which accounts it restricts. */
  names: ReadonlySet<string>;
}

export interface AnchorProgramFacts {
  /** Per instruction name, its accounts struct's fields. */
  instructions: ReadonlyMap<string, readonly AnchorAccountField[]>;
  /** Per instruction name, the keys its constraints tie together. */
  ties: ReadonlyMap<string, readonly AnchorTie[]>;
  /** Per instruction name, the constraints not read: what they require is unknown. */
  unread: ReadonlyMap<string, readonly UnreadConstraint[]>;
  /** Instructions whose handler reads accounts neither the struct nor the IDL lists. */
  readsRemaining: ReadonlySet<string>;
  /** Names of values some handler refuses when they are zero. */
  nonZero: ReadonlySet<string>;
  /** Per value name, the stored field a handler requires it to equal. */
  mustEqual: ReadonlyMap<string, string>;
}

export const NO_ANCHOR_FACTS: AnchorProgramFacts = {
  instructions: new Map(),
  ties: new Map(),
  unread: new Map(),
  readsRemaining: new Set(),
  nonZero: new Set(),
  mustEqual: new Map()
};

/** A field as its struct declares it, before nested structs are flattened. */
interface StructField {
  name: string;
  field: Omit<AnchorAccountField, "name">;
  ties: AnchorTie[];
  unread: UnreadConstraint[];
  /** The struct a nested group reuses, when the type names one. */
  group: string;
}

/**
 * `instructions` are the names the IDL declares: a function taking a
 * `Context<T>` is an instruction only under one of those names, so a helper
 * the instruction delegates to (`save_offer(ctx)`, every module's
 * `handler(ctx)`) is never read as one.
 */
export function readAnchorFacts(sources: readonly string[], instructions: readonly string[]): AnchorProgramFacts {
  const declared = new Set(instructions.map(instructionKey));
  const code = sources.map(stripComments);
  const structs = new Map<string, StructField[]>();
  const readers = new Set<string>();
  for (const source of code) {
    for (const [name, fields] of accountsStructs(source)) structs.set(name, fields);
    for (const { struct, body } of contextFunctions(source)) if (/\bremaining_accounts\b/.test(body)) readers.add(struct);
  }
  const read = new Map<string, AnchorAccountField[]>();
  const ties = new Map<string, AnchorTie[]>();
  const unread = new Map<string, UnreadConstraint[]>();
  const readsRemaining = new Set<string>();
  for (const source of code) {
    for (const { name, struct } of contextFunctions(source)) {
      if (!declared.has(instructionKey(name)) || !structs.has(struct)) continue;
      const flat = flattenAccountNodes(structNodes(struct, structs, 0));
      read.set(
        name,
        flat.map((account): AnchorAccountField => {
          const { token, ...field } = account.item.field;
          return { name: account.name, ...field, ...(token ? { token: flatToken(token, (key) => flatPath(flat, account.path.slice(0, -1), key)) } : {}) };
        })
      );
      ties.set(
        name,
        flat.flatMap((account) =>
          account.item.ties.map(([left, right]): AnchorTie => {
            const scope = account.path.slice(0, -1);
            return [flatPath(flat, scope, left), flatPath(flat, scope, right)];
          })
        )
      );
      unread.set(name, flat.flatMap((account) => account.item.unread));
      if (readers.has(struct)) readsRemaining.add(name);
    }
  }
  return { instructions: read, ties, unread, readsRemaining, nonZero: new Set(code.flatMap(refusedZeros)), mustEqual: new Map(code.flatMap(requiredEquals)) };
}

/** `require!(ticket.round == current_round)` and `require_eq!`: `current_round` is `ticket.round`, whichever side it is on. */
function requiredEquals(source: string): [string, string][] {
  const stored = String.raw`((?:\w+\s*\.\s*)+\w+)`;
  const value = String.raw`(?:args\s*\.\s*)?(\w+)(?!\s*[.(\w])`;
  const pairs = (text: string, between: string) => [
    ...[...text.matchAll(new RegExp(`${stored}\\s*${between}\\s*${value}`, "g"))].map(([, field, name]) => [name!, field!] as const),
    ...[...text.matchAll(new RegExp(`(?<![.\\w]\\s*)${value}\\s*${between}\\s*${stored}`, "g"))].map(([, name, field]) => [name!, field!] as const)
  ];
  return [
    ...[...source.matchAll(/\brequire!\s*\(([^;]*);/g)].flatMap((check) => pairs(check[1]!, "==")),
    ...[...source.matchAll(/\brequire_eq!\s*\(([^;]*);/g)].flatMap((check) => pairs(check[1]!, ","))
  ]
    .map(([name, field]): [string, string] => [name, field.replace(/\s+/g, "").replace(/^(?:ctx\.accounts|self)\./, "")])
    .filter(([name, field]) => field.includes(".") && !field.startsWith("args.") && !/^\d/.test(name));
}

/** `require!(x > 0)`, `require_gt!(x, 0)` and `if x == 0 { return Err(..) }`; `if x > 0 { .. }` refuses nothing. */
function refusedZeros(source: string): string[] {
  const checks = [
    ...[...source.matchAll(/\brequire!\s*\(([^;]*);/g)].flatMap((check) => [...check[1]!.matchAll(/(\w+)\s*(?:>|!=)\s*0\b/g)]),
    ...source.matchAll(/\brequire_(?:gt|neq)!\s*\(\s*(?:\w+\s*\.\s*)*(\w+)\s*,\s*0\b/g),
    ...source.matchAll(/\bif\s+(?:\w+\s*\.\s*)*(\w+)\s*==\s*0\s*\{\s*(?:return\s+)?(?:Err\b|err!)/g)
  ];
  return checks.map((check) => check[1]!);
}

function structNodes(struct: string, structs: ReadonlyMap<string, StructField[]>, depth: number): AccountNode<StructField>[] {
  return structs.get(struct)!.map((field) =>
    structs.has(field.group) && depth < 8
      ? { name: field.name, members: structNodes(field.group, structs, depth + 1) }
      : { name: field.name, item: field }
  );
}

function flatToken(token: AnchorTokenFacts, flatten: (key: string) => string): AnchorTokenFacts {
  if (token.kind === "mint") return token;
  return {
    ...token,
    ...(token.mint ? { mint: flatten(token.mint) } : {}),
    ...(token.authority ? { authority: flatten(token.authority) } : {})
  };
}

function flatPath(flat: readonly FlatAccount<StructField>[], scope: string[], path: string): string {
  const found = resolveAccountPath(flat, scope, path.split("."));
  return found ? [found.account.name, ...found.rest].join(".") : path;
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
function accountsStructs(source: string): Map<string, StructField[]> {
  const structs = new Map<string, StructField[]>();
  // The first struct after a derive that names `Accounts`: matching any derive
  // would let one on a private item swallow the accounts struct after it.
  const header = /#\[derive\([^)]*\bAccounts\b[^)]*\)\][\s\S]*?\bstruct\s+(\w+)/g;
  for (let match = header.exec(source); match; match = header.exec(source)) {
    const open = source.indexOf("{", header.lastIndex);
    if (open < 0) continue;
    const close = matching(source, open, "{", "}");
    if (close < 0) continue;
    structs.set(match[1]!, topLevelItems(source.slice(open + 1, close), true).flatMap(structField));
  }
  return structs;
}

function structField(item: string): StructField[] {
  // Anchor takes a private field like a public one.
  const declaration = /^\s*(?:pub\s*(?:\([^)]*\)\s*)?)?(\w+)\s*:\s*([\s\S]+)$/.exec(withoutAttributes(item));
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
  const name = declaration[1]!;
  const type = declaration[2]!;
  const createsOnce = constraints.includes("init");
  const token = tokenFacts(type, constraints);
  const seeds = constraints.flatMap((constraint) => /^seeds\s*=\s*\[([\s\S]*)\]$/.exec(constraint)?.[1]?.trim() ?? [])[0];
  return [{
    name,
    field: {
      creates: createsOnce || constraints.includes("init_if_needed"),
      createsOnce,
      ...(token ? { token } : {}),
      ...(seeds ? { seeds: seeds.replace(/\s+/g, " ").replace(/,$/, "").trim() } : {}),
      holds: holdsOf(type)
    },
    ...constraintTies(name, constraints, token),
    group: type.replace(/<[\s\S]*$/, "").trim()
  }];
}

function withoutAttributes(item: string): string {
  let rest = item;
  for (let start = rest.indexOf("#["); start >= 0; start = rest.indexOf("#[")) {
    const close = matching(rest, start + 1, "[", "]");
    if (close < 0) return rest;
    rest = `${rest.slice(0, start)} ${rest.slice(close + 1)}`;
  }
  return rest;
}

function holdsOf(type: string): AnchorHolds {
  // `Option<Box<Account<'info, state::Vault>>>` is an `Account` of `Vault`.
  let inner = type.trim();
  for (let wrapped = /^(?:Option|Box)\s*<([\s\S]*)>$/.exec(inner); wrapped; wrapped = /^(?:Option|Box)\s*<([\s\S]*)>$/.exec(inner)) {
    inner = wrapped[1]!.trim();
  }
  const shape = /^(?:\w+::)*(\w+)\s*(?:<([\s\S]*)>)?$/.exec(inner);
  if (!shape) return { kind: "unchecked" };
  const last = topLevelItems(shape[2] ?? "", true).at(-1) ?? "";
  const named = /^(?:\w+::)*(\w+)$/.exec(last.trim())?.[1];
  switch (shape[1]) {
    case "Signer":
      return { kind: "signer" };
    case "SystemAccount":
      return { kind: "wallet" };
    case "Program":
    case "Interface":
      return named ? { kind: "program", type: named, oneOf: shape[1] === "Interface" } : { kind: "unchecked" };
    case "Account":
    case "InterfaceAccount":
    case "AccountLoader":
    case "LazyAccount":
      if (named === "Mint" || named === "TokenAccount") return { kind: "token" };
      return named ? { kind: "data", type: named } : { kind: "unchecked" };
    default:
      return { kind: "unchecked" };
  }
}

function constraintTies(
  name: string,
  constraints: string[],
  token: AnchorTokenFacts | undefined
): { ties: AnchorTie[]; unread: UnreadConstraint[] } {
  const ties: AnchorTie[] = [];
  const unread: UnreadConstraint[] = [];
  const tie = (left: string, right: string): boolean => {
    const [a, b] = [keyPath(left), keyPath(right)];
    if (a && b) ties.push([a, b]);
    return a !== undefined && b !== undefined;
  };
  for (const constraint of constraints) {
    const match = /^(has_one|address|constraint)\s*=\s*([\s\S]+)$/.exec(constraint);
    if (!match) continue;
    const value = match[2]!.replace(/\s@\s[\s\S]*$/, "").trim();
    const read =
      match[1] === "has_one"
        ? tie(`${name}.${value}`, value)
        : match[1] === "address"
          ? tie(name, value)
          : value
              .split(/&&|\|\|/)
              .map((part) => part.split("=="))
              .map((sides) => sides.length === 2 && tie(sides[0]!, sides[1]!))
              .every(Boolean);
    if (!read) unread.push({ text: value.replace(/\s+/g, " "), names: new Set([name, ...(value.match(/\b[a-z_]\w*/g) ?? [])]) });
  }
  if (token?.kind === "token_account") {
    if (token.authority) tie(`${name}.owner`, token.authority);
    if (token.mint) tie(`${name}.mint`, token.mint);
  }
  return { ties, unread };
}

/** A PDA the source seeds and the IDL does not describe, since Anchor leaves out seeds it cannot express. */
export interface UnlistedPda {
  seeds: string;
  /** Other slot names with the same seeds: for the same inputs, the same account. */
  sameAs: string[];
}

/** By slot name. `listed` says whether the IDL gives the slot's address in that instruction. */
export function unlistedPdas(
  facts: AnchorProgramFacts,
  listed: (instruction: string, account: string) => boolean
): ReadonlyMap<string, UnlistedPda> {
  // An instruction that creates the account may seed it from its args; one that
  // uses it says the seeds in terms of accounts, so that form comes first.
  const forms = new Map<string, string[]>();
  const fields = [...facts.instructions].flatMap(([instruction, list]) => list.map((field) => ({ instruction, field })));
  for (const { instruction, field } of [...fields.filter(({ field }) => !field.creates), ...fields.filter(({ field }) => field.creates)]) {
    if (field.seeds !== undefined && !listed(instruction, field.name)) forms.set(field.name, [...(forms.get(field.name) ?? []), field.seeds]);
  }
  return new Map(
    [...forms].map(([name, seeds]) => [
      name,
      { seeds: seeds[0]!, sameAs: [...forms].filter(([other, theirs]) => other !== name && theirs.some((form) => seeds.includes(form))).map(([other]) => other).sort() }
    ])
  );
}

/** `*vault.key().as_ref()` is `vault`; an expression that is no plain path is undefined. */
function keyPath(expression: string): string | undefined {
  const path = expression
    .replace(/\s+/g, "")
    .replace(/^[&*(]+/, "")
    .replace(/\)+$/, (close) => (expression.includes("(") ? close : ""))
    .replace(/\.(?:key|as_ref|to_account_info|to_bytes|load|clone)\(\)\??/g, "")
    .replace(/\)$/, "");
  return /^[a-z_]\w*(?:\.[a-z_]\w*)*$/.test(path) ? path : undefined;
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

interface ContextFunction {
  name: string;
  struct: string;
  body: string;
}

/** `fn name(ctx: Context<..., Struct<'info>>, ...) { body }`. */
function contextFunctions(source: string): ContextFunction[] {
  const found: ContextFunction[] = [];
  const fn = /\bfn\s+(\w+)\s*(?:<[^>]*>)?\s*\(\s*(?:mut\s+)?\w+\s*:\s*&?\s*(?:mut\s+)?Context\s*</g;
  for (let match = fn.exec(source); match; match = fn.exec(source)) {
    const open = fn.lastIndex - 1;
    const close = matching(source, open, "<", ">");
    if (close < 0) continue;
    const struct = source.slice(open + 1, close).match(/\b[A-Z]\w*/g)?.at(-1);
    if (!struct) continue;
    const start = source.indexOf("{", close);
    const end = start < 0 ? -1 : matching(source, start, "{", "}");
    found.push({ name: match[1]!, struct, body: end < 0 ? "" : source.slice(start, end) });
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
