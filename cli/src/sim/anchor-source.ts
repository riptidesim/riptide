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
  /** `zero`: made by the caller beforehand, at any address, and filled here. */
  zeroed?: true;
  token?: AnchorTokenFacts;
  /** The expressions inside `seeds = [...]`, as written. */
  seeds?: string;
  /** What each of them is, and last the program of `seeds::program` when the PDA is another program's. */
  seedParts?: SeedPart[];
  /** What the field's Rust type says the account is. */
  holds: AnchorHolds;
  /** Where it is declared, as `file:line`. */
  at: string;
}

/** One value a PDA is derived from. */
export type SeedPart =
  /** Hex. */
  | { bytes: string }
  /** An account, or a key one stores, as a dotted path. */
  | { key: string }
  /** An arg, a number an account stores, a call: the address differs from call to call, or may. */
  | { unsettled: string };

/** One Rust file, by the name a reader of init's output would open it under. */
export interface AnchorSource {
  file: string;
  text: string;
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

// Every key constraint (`has_one`, `address`, `constraint = a == b`, a token's
// `authority` and `mint`) becomes exactly one of the three below, each with the
// line it is on. Nothing is dropped: a constraint this reader cannot follow is
// what makes an account ambiguous, so losing it would make a guess look declared.

/**
 * Two keys the program requires to be equal, as dotted paths: an account's own
 * address (`owner`) or a key it stores (`position.owner`).
 */
export interface AnchorTie {
  left: string;
  right: string;
  at: string;
}

/** A key the program requires to be a constant. */
export interface FixedKey {
  path: string;
  /** As the source writes it: `constants::USDC_MINT`. */
  constant: string;
  /** Its value; undefined when the program's source does not define it, or defines it twice. */
  address?: string;
  at: string;
}

/** A constraint this reader could not turn into one required key. */
export interface UnreadConstraint {
  text: string;
  /** The account it is on and the names in it, to see which accounts it restricts. */
  names: ReadonlySet<string>;
  /** The keys it may limit, as dotted paths. Empty for `a != b`, which says only what a key is not. */
  paths: readonly string[];
  /** For `a == b || a == c`, the pairs it accepts. */
  choices: ReadonlyArray<readonly [string, string]>;
  at: string;
}

export interface AnchorProgramFacts {
  /** Why the source may be another program's: its name is not the IDL's. */
  assumed?: string;
  /** Per instruction name, its accounts struct's fields. */
  instructions: ReadonlyMap<string, readonly AnchorAccountField[]>;
  /** Per instruction name, the keys its constraints tie together. */
  ties: ReadonlyMap<string, readonly AnchorTie[]>;
  /** Per instruction name, the keys its constraints fix to a constant. */
  fixed: ReadonlyMap<string, readonly FixedKey[]>;
  /** Per instruction name, the constraints not read: what they require is unknown. */
  unread: ReadonlyMap<string, readonly UnreadConstraint[]>;
  /** Per instruction name, why its accounts struct is not known: two definitions share a name. */
  ambiguous: ReadonlyMap<string, string>;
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
  fixed: new Map(),
  unread: new Map(),
  ambiguous: new Map(),
  readsRemaining: new Set(),
  nonZero: new Set(),
  mustEqual: new Map()
};

/** A field as its struct declares it, before nested structs are flattened. */
interface StructField {
  name: string;
  field: Omit<AnchorAccountField, "name" | "seedParts">;
  seedTerms: SeedTerm[];
  file: string;
  ties: AnchorTie[];
  fixed: Array<Omit<FixedKey, "address">>;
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
export function readAnchorFacts(sources: readonly AnchorSource[], instructions: readonly string[]): AnchorProgramFacts {
  const declared = new Set(instructions.map(instructionKey));
  const code = sources.map(({ file, text }): AnchorSource => ({ file, text: stripComments(text) }));
  const definitions = new Map<string, StructDefinition[]>();
  const readers = new Set<string>();
  const taken = new Map<string, Set<string>>();
  for (const source of code) {
    for (const [name, definition] of accountsStructs(source)) definitions.set(name, [...(definitions.get(name) ?? []), definition]);
    for (const { name, struct, body } of contextFunctions(source.text)) {
      if (/\bremaining_accounts\b/.test(body)) readers.add(struct);
      if (declared.has(instructionKey(name))) taken.set(name, (taken.get(name) ?? new Set()).add(struct));
    }
  }
  const constants = new Constants(code);
  const read = new Map<string, AnchorAccountField[]>();
  const ties = new Map<string, AnchorTie[]>();
  const fixed = new Map<string, FixedKey[]>();
  const unread = new Map<string, UnreadConstraint[]>();
  const ambiguous = new Map<string, string>();
  const readsRemaining = new Set<string>();
  for (const [name, structs] of taken) {
    const known = [...structs].filter((struct) => definitions.has(struct));
    if (known.length === 0) continue;
    // Which of two the program compiles is for its modules to say, and they are not read.
    const unsure =
      structs.size > 1
        ? `functions named \`${name}\` take ${[...structs].map((struct) => `\`${struct}\` (${definitions.get(struct)?.[0]!.at ?? "not in this source"})`).join(" and ")}`
        : definedTwice(known[0]!, definitions, 0);
    if (unsure !== undefined) {
      ambiguous.set(name, unsure);
      continue;
    }
    const flat = flattenAccountNodes(structNodes(known[0]!, definitions, 0));
    const flatIn = (account: FlatAccount<StructField>) => (key: string) => flatPath(flat, account.path.slice(0, -1), key);
    read.set(
      name,
      flat.map((account): AnchorAccountField => {
        const { token, ...field } = account.item.field;
        const seedParts = account.item.seedTerms.map((term): SeedPart => {
          if ("path" in term) return { key: flatIn(account)(term.path) };
          if (!("constant" in term)) return term;
          const bytes = bytesOf(constants.value(term.constant, account.item.file));
          return bytes === undefined ? { unsettled: term.constant } : { bytes };
        });
        return { name: account.name, ...field, ...(seedParts.length > 0 ? { seedParts } : {}), ...(token ? { token: flatToken(token, flatIn(account)) } : {}) };
      })
    );
    ties.set(
      name,
      flat.flatMap((account) => account.item.ties.map((tie) => ({ ...tie, left: flatIn(account)(tie.left), right: flatIn(account)(tie.right) })))
    );
    fixed.set(
      name,
      flat.flatMap((account) =>
        account.item.fixed.map((key): FixedKey => {
          const address = addressOf(constants.value(key.constant, account.item.file));
          return { ...key, path: flatIn(account)(key.path), ...(address ? { address } : {}) };
        })
      )
    );
    unread.set(
      name,
      flat.flatMap((account) =>
        account.item.unread.map((constraint) => ({
          ...constraint,
          paths: constraint.paths.map(flatIn(account)),
          choices: constraint.choices.map(([left, right]) => [flatIn(account)(left), flatIn(account)(right)] as const)
        }))
      )
    );
    if (readers.has(known[0]!)) readsRemaining.add(name);
  }
  const texts = code.map(({ text }) => text);
  return {
    instructions: read,
    ties,
    fixed,
    unread,
    ambiguous,
    readsRemaining,
    nonZero: new Set(texts.flatMap(refusedZeros)),
    mustEqual: new Map(texts.flatMap(requiredEquals))
  };
}

interface StructDefinition {
  fields: StructField[];
  at: string;
}

/** Where `struct`, or a group nested in it, has more than one definition. */
function definedTwice(struct: string, definitions: ReadonlyMap<string, StructDefinition[]>, depth: number): string | undefined {
  const found = definitions.get(struct) ?? [];
  if (found.length > 1) return `\`${struct}\` is defined at ${found.map(({ at }) => at).join(" and at ")}`;
  if (depth >= 8) return undefined;
  for (const { group } of found[0]?.fields ?? []) {
    const nested = definitions.has(group) ? definedTwice(group, definitions, depth + 1) : undefined;
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/**
 * The constants the program's source defines, by what a use of one in some file
 * must mean. A name with two values (one per cluster, say) has none, and neither
 * has one that comes from another crate: `ext::MINT` is not this source's `MINT`.
 */
class Constants {
  private readonly values = new Map<string, Set<string>>();
  private readonly definedIn = new Map<string, Set<string>>();
  private readonly modules = new Set(["crate", "self", "super"]);
  private readonly text = new Map<string, string>();

  constructor(sources: readonly AnchorSource[]) {
    for (const { file, text } of sources) {
      this.text.set(file, text);
      // `constants.rs` and `constants/mod.rs` are the module `constants`.
      for (const segment of file.replace(/\.rs$/, "").split("/").slice(-2)) this.modules.add(segment);
      for (const [, name] of text.matchAll(/\bmod\s+(\w+)/g)) this.modules.add(name!);
      for (const [, name, value] of text.matchAll(/\b(?:const|static)\s+([A-Z]\w*)\s*:[^=;]*(?:;[^=;]*)?=\s*([^;]*);/g)) {
        this.values.set(name!, (this.values.get(name!) ?? new Set()).add(value!.trim()));
        this.definedIn.set(name!, (this.definedIn.get(name!) ?? new Set()).add(file));
      }
    }
  }

  value(constant: string, file: string): string | undefined {
    const modules = constant.split("::");
    const name = modules.pop()!;
    const [value, another] = this.values.get(name) ?? [];
    if (value === undefined || another !== undefined) return undefined;
    const own = modules.length > 0 ? modules.every((module) => this.modules.has(module)) : this.isOwn(name, file);
    return own ? value : undefined;
  }

  /** Whether a bare `name` in `file` is the source's own: defined there, or not imported from elsewhere. */
  private isOwn(name: string, file: string): boolean {
    if (this.definedIn.get(name)!.has(file)) return true;
    const imports = [...(this.text.get(file) ?? "").matchAll(/\buse\s+(?:::)?([^;]+);/g)].map(([, path]) => path!);
    const naming = imports.filter((path) => new RegExp(`\\b${name}\\b`).test(path));
    if (naming.some((path) => new RegExp(`\\bas\\s+${name}\\b`).test(path))) return false;
    const fromHere = (path: string) => this.modules.has(/^\w*/.exec(path)![0]);
    if (naming.length > 0) return naming.every(fromHere);
    return imports.filter((path) => path.includes("*")).every((path) => fromHere(path) || /^(?:anchor_|solana_|spl_)/.test(path));
  }
}

function addressOf(value: string | undefined): string | undefined {
  return /^(?:\w+\s*::\s*)*(?:pubkey!|from_str_const)\s*\(\s*"([1-9A-HJ-NP-Za-km-z]{32,44})"\s*,?\s*\)$/.exec(value ?? "")?.[1];
}

/** The bytes of `b"pool"`, `"pool".as_bytes()` and the like, in hex; an escape in it is not read. */
function bytesOf(value: string | undefined): string | undefined {
  const text = /^[&*]*b?"([^"\\]*)"(?:\.as_(?:ref|bytes|slice)\(\)|\[\.\.\])?$/.exec((value ?? "").trim())?.[1];
  return text === undefined ? undefined : Buffer.from(text).toString("hex");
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

/**
 * Names the program refuses at 0, or below a minimum of its own that may be
 * above 0: `require!(x > 0)`, `require_gte!(x, pool.minimum)` and
 * `if x < pool.minimum { return Err(..) }`. `if x > 0 { .. }` refuses nothing.
 */
function refusedZeros(source: string): string[] {
  const checks = [
    ...[...source.matchAll(/\brequire!\s*\(([^;]*);/g)].flatMap((check) => [
      ...check[1]!.matchAll(/(\w+)\s*(?:>=?|!=\s*0\b)/g),
      ...check[1]!.matchAll(/<=?\s*(?:\w+\s*\.\s*)*(\w+)/g)
    ]),
    ...source.matchAll(/\brequire_(?:gte?!\s*\(\s*(?:\w+\s*\.\s*)*(\w+)\s*,|neq!\s*\(\s*(?:\w+\s*\.\s*)*(\w+)\s*,\s*0\b)/g),
  ];
  const refusals = [...source.matchAll(/\bif\s+([^{;]+)\{\s*(?:msg!\s*\([^;]*\)\s*;\s*)*(?:return\s+)?(?:Err\b|err!)/g)].flatMap(([, condition]) =>
    condition!.split(/\|\||&&/).flatMap((part) => {
      const [, left, comparison, right] = /^([^=<>!]+)(==|<=?|>=?)([^=<>]+)$/.exec(unwrapped(part)) ?? [];
      const least = comparison === "==" ? (right!.trim() === "0" ? left : undefined) : comparison?.startsWith("<") ? left : right;
      return /^(?:\w+\s*\.\s*)*(\w+)$/.exec(least?.trim() ?? "")?.[1] ?? [];
    })
  );
  return [...checks.map((check) => check[1] ?? check[2]!), ...refusals];
}

function structNodes(struct: string, definitions: ReadonlyMap<string, StructDefinition[]>, depth: number): AccountNode<StructField>[] {
  return definitions.get(struct)![0]!.fields.map((field) =>
    definitions.has(field.group) && depth < 8
      ? { name: field.name, members: structNodes(field.group, definitions, depth + 1) }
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
  const files = await rustFiles(program.dir);
  const facts = readAnchorFacts(
    await Promise.all(
      files.map(async (file) => ({ file: path.relative(root, file).replaceAll(path.sep, "/"), text: await readFile(file, "utf8").catch(() => "") }))
    ),
    instructions
  );
  return program.named ? facts : { ...facts, assumed: `the source is that of \`${path.basename(program.dir)}\`, the only program here, whose name is not the IDL's` };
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
async function targetProgramDir(root: string, programName: string | undefined): Promise<{ dir: string; named: boolean } | undefined> {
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
    if (matches.length === 1) return { dir: matches[0]!, named: true };
    if (matches.length > 1) return undefined;
  }
  return dirs.length === 1 ? { dir: dirs[0]!, named: false } : undefined;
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

/** Comments become spaces, so every line keeps its number. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/\/\/[^\n]*/g, " ");
}

/** `#[derive(Accounts)] pub struct Name { ... }` → its fields, one entry per definition. */
function accountsStructs({ file, text }: AnchorSource): Array<[string, StructDefinition]> {
  const at = (offset: number) => `${file}:${text.slice(0, offset).split("\n").length}`;
  const structs: Array<[string, StructDefinition]> = [];
  // The first struct after a derive that names `Accounts`: matching any derive
  // would let one on a private item swallow the accounts struct after it.
  const header = /#\[derive\([^)]*\bAccounts\b[^)]*\)\][\s\S]*?\bstruct\s+(\w+)/g;
  for (let match = header.exec(text); match; match = header.exec(text)) {
    const open = text.indexOf("{", header.lastIndex);
    if (open < 0) continue;
    const close = matching(text, open, "{", "}");
    if (close < 0) continue;
    const items = itemSpans(text.slice(open + 1, close), true);
    structs.push([match[1]!, { at: at(header.lastIndex), fields: items.flatMap((item) => structField(item.text, (offset) => at(open + 1 + item.start + offset))) }]);
  }
  return structs;
}

function structField(item: string, at: (offset: number) => string): StructField[] {
  // Anchor takes a private field like a public one.
  const declaration = /^\s*(?:pub\s*(?:\([^)]*\)\s*)?)?(\w+)\s*:\s*([\s\S]+)$/.exec(withoutAttributes(item));
  if (!declaration) return [];
  const constraints: Constraint[] = [];
  const attribute = /#\[account\(/g;
  for (let match = attribute.exec(item); match; match = attribute.exec(item)) {
    const open = match.index + match[0].length - 1;
    const close = matching(item, open, "(", ")");
    if (close < 0) break;
    constraints.push(...itemSpans(item.slice(open + 1, close), false).map(({ text, start }) => ({ text, at: at(open + 1 + start) })));
    attribute.lastIndex = close;
  }
  const name = declaration[1]!;
  const type = declaration[2]!;
  const texts = constraints.map(({ text }) => text);
  const createsOnce = texts.includes("init");
  const token = tokenFacts(type, texts);
  const seeds = texts.flatMap((constraint) => /^seeds\s*=\s*\[([\s\S]*)\]$/.exec(constraint)?.[1]?.trim() ?? [])[0];
  const seedsProgram = texts.flatMap((constraint) => /^seeds\s*::\s*program\s*=\s*([\s\S]+)$/.exec(constraint)?.[1] ?? [])[0];
  return [{
    name,
    field: {
      creates: createsOnce || texts.includes("init_if_needed"),
      createsOnce,
      ...(texts.includes("zero") ? { zeroed: true as const } : {}),
      ...(token ? { token } : {}),
      ...(seeds ? { seeds: seeds.replace(/\s+/g, " ").replace(/,$/, "").trim() } : {}),
      holds: holdsOf(type),
      at: at(item.search(new RegExp(`\\b${name}\\s*:(?!:)[^:]`)))
    },
    seedTerms: seeds ? [...topLevelItems(seeds, false), ...(seedsProgram ? [seedsProgram] : [])].map(seedTerm) : [],
    file: at(0).replace(/:\d+$/, ""),
    ...keyConstraints(name, constraints, token !== undefined && token.kind === "token_account"),
    group: type.replace(/<[\s\S]*$/, "").trim()
  }];
}

interface Constraint {
  text: string;
  at: string;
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

/** A key as a constraint writes it: a path to an account or a stored key, or a constant. */
type KeyTerm = { path: string } | { constant: string };

function keyConstraints(name: string, constraints: readonly Constraint[], isToken: boolean): Pick<StructField, "ties" | "fixed" | "unread"> {
  const read: Pick<StructField, "ties" | "fixed" | "unread"> = { ties: [], fixed: [], unread: [] };
  /** `left == right`, or false when either is no plain key. */
  const equal = (left: string, right: string, at: string): boolean => {
    const [a, b] = [keyTerm(left), keyTerm(right)];
    if (!a || !b) return false;
    if ("path" in a && "path" in b) read.ties.push({ left: a.path, right: b.path, at });
    else if ("path" in a && "constant" in b) read.fixed.push({ path: a.path, constant: b.constant, at });
    else if ("constant" in a && "path" in b) read.fixed.push({ path: b.path, constant: a.constant, at });
    else return false;
    return true;
  };
  const skip = (text: string, at: string, paths: readonly string[], choices: UnreadConstraint["choices"] = []) =>
    void read.unread.push({ text: text.replace(/\s+/g, " ").trim(), names: new Set([name, ...(text.match(/\b[a-z_]\w*/g) ?? [])]), paths, choices, at });
  const condition = (text: string, at: string): void => {
    const inner = unwrapped(text);
    const either = splitOutside(inner, "||");
    if (either.length > 1) {
      const pairs = either.map((part) => splitOutside(unwrapped(part), "==").map(keyTerm));
      const choices = pairs.flatMap(([a, b, more]) => (a && b && !more ? [[termText(a), termText(b)] as const] : []));
      return skip(inner, at, keyPathsIn(inner), choices);
    }
    const all = splitOutside(inner, "&&");
    if (all.length > 1) return all.forEach((part) => condition(part, at));
    const sides = splitOutside(inner, "==");
    if (sides.length === 2 && equal(sides[0]!, sides[1]!, at)) return;
    skip(inner, at, splitOutside(inner, "!=").length === 2 ? [] : keyPathsIn(inner));
  };
  for (const { text, at } of constraints) {
    const match = /^(has_one|address|constraint|(?:associated_token|token)::(?:authority|mint))\s*=\s*([\s\S]+)$/.exec(text);
    if (!match) continue;
    const value = match[2]!.replace(/\s@\s[\s\S]*$/, "").trim();
    const key = match[1]!;
    if (key === "constraint") condition(value, at);
    else if (key === "has_one") equal(`${name}.${value}`, value, at) || skip(value, at, [`${name}.${value}`, ...keyPathsIn(value)]);
    else if (key === "address") equal(name, value, at) || skip(value, at, [name, ...keyPathsIn(value)]);
    else if (isToken) {
      const path = `${name}.${key.endsWith("mint") ? "mint" : "owner"}`;
      if (!equal(path, value, at)) skip(value, at, [path, ...keyPathsIn(value)]);
    }
  }
  return read;
}

function termText(term: KeyTerm): string {
  return "path" in term ? term.path : term.constant;
}

/** `(a == b)` is `a == b`. */
function unwrapped(text: string): string {
  let inner = text.trim();
  while (inner.startsWith("(") && matching(inner, 0, "(", ")") === inner.length - 1) inner = inner.slice(1, -1).trim();
  return inner;
}

function splitOutside(text: string, operator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if ("([{".includes(text[index]!)) depth += 1;
    else if (")]}".includes(text[index]!)) depth -= 1;
    else if (depth === 0 && text.startsWith(operator, index)) {
      parts.push(text.slice(start, index));
      start = index + operator.length;
      index = start - 1;
    }
  }
  return [...parts, text.slice(start)];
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

const KEY_CALLS = /\.(?:key|as_ref|to_account_info|to_bytes|load|clone)\(\)\??/g;

/**
 * Every path in `text`, `vault` for `vault.key()` and for `is_ours(&vault)`.
 * `vault.is_open()` compares it with nothing, so it says what state the vault
 * is in and not which vault it is.
 */
function keyPathsIn(text: string): string[] {
  return [...text.replace(/\s+/g, "").replace(KEY_CALLS, "").matchAll(/(?<![\w.:])([a-z_]\w*(?:\.[a-z_]\w*)*)(?!\w|::|!)(\(\)?)?/g)].flatMap(([, path, called]) => {
    const keys = called === "()" ? "" : called ? path!.split(".").slice(0, -1).join(".") : path!;
    return keys === "" ? [] : [keys];
  });
}

type SeedTerm = KeyTerm | { bytes: string } | { unsettled: string };

function seedTerm(expression: string): SeedTerm {
  const bytes = bytesOf(expression);
  if (bytes !== undefined) return { bytes };
  return keyTerm(expression.replace(/\.as_(?:bytes|slice)\(\)\s*$/, "")) ?? { unsettled: expression.replace(/\s+/g, " ").trim() };
}

/** `*vault.key().as_ref()` is the path `vault`; an expression that is neither a plain path nor a constant is undefined. */
function keyTerm(expression: string): KeyTerm | undefined {
  const term = expression
    .replace(/\s+/g, "")
    .replace(/^[&*(]+/, "")
    .replace(/\)+$/, (close) => (expression.includes("(") ? close : ""))
    .replace(KEY_CALLS, "")
    .replace(/\)$/, "");
  if (/^[a-z_]\w*(?:\.[a-z_]\w*)*$/.test(term)) return { path: term };
  return /^(?:\w+::)*[A-Z][A-Z0-9_]*$/.test(term) ? { constant: term } : undefined;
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
  return itemSpans(text, angles).map((item) => item.text);
}

/** The same items, each with where its trimmed text starts. */
function itemSpans(text: string, angles: boolean): Array<{ text: string; start: number }> {
  const items: Array<{ text: string; start: number }> = [];
  const push = (from: number, to: number) => {
    const raw = text.slice(from, to);
    items.push({ text: raw.trim(), start: from + raw.length - raw.trimStart().length });
  };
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
      push(start, index);
      start = index + 1;
    }
  }
  if (text.slice(start).trim().length > 0) push(start, text.length);
  return items;
}
