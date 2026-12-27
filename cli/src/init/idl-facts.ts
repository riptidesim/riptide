// IDL facts `riptide init` needs to write a defaulted adapter.
//
// This is deliberately narrower than `cli/src/sim/idl.ts` (codegen) and
// `cli/src/lint/index.ts` (cross-checking): init only needs the declared
// facts that let it decide what it may write down without inventing
// anything — instruction account slots, argument types, account field
// layouts, and whether a struct has a fixed Borsh size.
//
// Every helper here answers "what did the IDL declare?" and returns
// `undefined` rather than a best guess when the answer is not declared.

import { readFileSync } from "node:fs";

import { argLeavesFromRawIdl, type ArgLeaf } from "../sim/arg-leaves.js";
import { flattenIdlAccounts } from "../sim/instruction-accounts.js";
import { derivedAccountsFromRawIdl, type DerivedAccounts } from "../sim/account-coverage.js";

export interface IdlAccountSlot {
  name: string;
  signer: boolean;
  writable: boolean;
  optional: boolean;
  address?: string;
  /** Accounts whose stored field of this account's name must equal its address (`has_one`). */
  relations: string[];
  /** PDA seeds, when the IDL declares them. */
  seeds?: IdlSeed[];
  /** The program the PDA belongs to, when it is another one. */
  seedsProgram?: IdlSeed;
  /** The PDA belongs to another program. */
  foreignPda: boolean;
}

export type IdlSeed =
  /** `bytes` in hex, when the IDL's form of them is one this reader knows. */
  | { kind: "const"; bytes?: string }
  | { kind: "arg"; path?: string }
  /** `path` is an account, or a field one stores; `type` is that account's type. */
  | { kind: "account"; path: string; type?: string }
  | { kind: "unknown" };

export interface IdlInstructionFacts {
  name: string;
  /** Every value the args are made of, args structs opened up. */
  args: ArgLeaf[];
  accounts: IdlAccountSlot[];
  returns: boolean;
}

export interface IdlFieldFacts {
  name: string;
  type: unknown;
}

export interface IdlAccountFacts {
  name: string;
  /** `accounts[].size` when the IDL declares it. */
  declaredSize?: number;
  /** Length of the declared account discriminator, when present. */
  discriminatorLength?: number;
  fields: IdlFieldFacts[];
}

export interface IdlFacts {
  instructions: IdlInstructionFacts[];
  accounts: IdlAccountFacts[];
  /** Struct field layouts by normalized type name, for size resolution. */
  typeFields: Map<string, IdlFieldFacts[]>;
  /** Each enum's variants, as the types of their fields. */
  enumVariants: Map<string, unknown[][]>;
  /** Per instruction, the accounts the generated `resolve` derives. */
  derivedAccounts: DerivedAccounts;
}

/** Anchor's default account discriminator width, used when the IDL omits one. */
export const DEFAULT_DISCRIMINATOR_BYTES = 8;

/** `vault_state` and `VaultState` name the same IDL item. */
export function normalizeIdlName(value: string): string {
  return value.replace(/[_-]/g, "").toLowerCase();
}

export function readIdlFacts(idlPath: string): IdlFacts | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(idlPath, "utf8"));
  } catch {
    return undefined;
  }
  return collectIdlFacts(parsed);
}

export function collectIdlFacts(parsed: unknown): IdlFacts | undefined {
  const root = record(parsed);
  if (!root) return undefined;

  const typeFields = new Map<string, IdlFieldFacts[]>();
  const enumVariants = new Map<string, unknown[][]>();
  for (const entry of array(root.types)) {
    const type = record(entry);
    const name = nonEmptyString(type?.name);
    if (!type || !name) continue;
    const shape = record(type.type);
    if (shape?.kind === "enum") enumVariants.set(normalizeIdlName(name), array(shape.variants).map(variantTypes));
    else typeFields.set(normalizeIdlName(name), fieldFacts(type));
  }

  const accounts: IdlAccountFacts[] = [];
  for (const entry of array(root.accounts)) {
    const account = record(entry);
    const name = nonEmptyString(account?.name);
    if (!account || !name) continue;
    const inline = fieldFacts(account);
    accounts.push({
      name,
      declaredSize: positiveInteger(account.size),
      // `[]` declares no discriminator (a native program's raw struct); only an absent one is Anchor's default.
      discriminatorLength: Array.isArray(account.discriminator) ? account.discriminator.length : undefined,
      fields: inline.length > 0 ? inline : (typeFields.get(normalizeIdlName(name)) ?? [])
    });
  }

  const leaves = argLeavesFromRawIdl(parsed);
  const instructions: IdlInstructionFacts[] = [];
  for (const entry of array(root.instructions)) {
    const instruction = record(entry);
    const name = nonEmptyString(instruction?.name);
    if (!instruction || !name) continue;
    instructions.push({
      name,
      args: leaves.get(name) ?? [],
      accounts: accountSlots(array(instruction.accounts)),
      returns: instruction.returns !== undefined
    });
  }

  for (const account of accounts) {
    typeFields.set(normalizeIdlName(account.name), account.fields);
  }

  return accounts.length > 0 || instructions.length > 0
    ? { instructions, accounts, typeFields, enumVariants, derivedAccounts: derivedAccountsFromRawIdl(parsed) }
    : undefined;
}

function accountSlots(entries: unknown[]): IdlAccountSlot[] {
  return flattenIdlAccounts(entries).map((entry) => ({
    name: entry.name,
    signer: entry.signer === true || entry.isSigner === true,
    writable: entry.writable === true || entry.isMut === true,
    optional: entry.optional === true || entry.isOptional === true,
    address: nonEmptyString(entry.address) ?? undefined,
    relations: array(entry.relations).filter((name): name is string => typeof name === "string"),
    seeds: Array.isArray(record(entry.pda)?.seeds) ? array(record(entry.pda)!.seeds).map(seedFacts) : undefined,
    ...(record(entry.pda)?.program !== undefined ? { seedsProgram: seedFacts(record(entry.pda)!.program) } : {}),
    foreignPda: record(entry.pda)?.program !== undefined
  }));
}

function seedFacts(raw: unknown): IdlSeed {
  const seed = record(raw);
  if (seed?.kind === "const") {
    const bytes = constBytes(seed.value);
    return { kind: "const", ...(bytes === undefined ? {} : { bytes }) };
  }
  const path = nonEmptyString(seed?.path);
  if (seed?.kind === "arg") return { kind: "arg", ...(path ? { path } : {}) };
  if (seed?.kind !== "account" || !path) return { kind: "unknown" };
  const type = nonEmptyString(seed.account);
  return { kind: "account", path, ...(type ? { type } : {}) };
}

/** Anchor writes a constant seed as its bytes, or before 0.30 as text. */
function constBytes(value: unknown): string | undefined {
  if (typeof value === "string") return Buffer.from(value).toString("hex");
  return Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte < 256) ? Buffer.from(value as number[]).toString("hex") : undefined;
}

/** Deeper than any real layout: only a type that contains itself reaches it. */
const MAX_TYPE_DEPTH = 64;

type TypeTables = Pick<IdlFacts, "typeFields" | "enumVariants">;

/**
 * The bytes Anchor allots an IDL type: an option with its value, an enum with
 * its largest variant. Undefined for anything variable-length (`vec`,
 * `string`, `bytes`) or undeclared, because a fixed allocation for those would
 * be an invention.
 */
export function fixedTypeSize(type: unknown, tables: TypeTables, depth = 0): number | undefined {
  if (depth > MAX_TYPE_DEPTH) return undefined;

  if (typeof type === "string") return scalarSize(type);

  const shape = record(type);
  if (!shape) return undefined;

  if ("array" in shape) {
    const spec = array(shape.array);
    if (spec.length !== 2) return undefined;
    const element = fixedTypeSize(spec[0], tables, depth + 1);
    const count = positiveInteger(spec[1]) ?? (spec[1] === 0 ? 0 : undefined);
    if (element === undefined || count === undefined) return undefined;
    return element * count;
  }

  if ("option" in shape || "coption" in shape) {
    const inner = fixedTypeSize("option" in shape ? shape.option : shape.coption, tables, depth + 1);
    return inner === undefined ? undefined : 1 + inner;
  }

  if ("defined" in shape) {
    const name = definedTypeName(shape.defined);
    if (!name) return undefined;
    const variants = tables.enumVariants.get(normalizeIdlName(name));
    if (variants) {
      const sizes = variants.map((types) => totalSize(types, tables, depth + 1));
      return sizes.length > 0 && sizes.every((size) => size !== undefined) ? 1 + Math.max(...sizes) : undefined;
    }
    const fields = tables.typeFields.get(normalizeIdlName(name));
    return fields && fixedFieldsSize(fields, tables, depth + 1);
  }

  return undefined;
}

export function fixedFieldsSize(fields: IdlFieldFacts[], tables: TypeTables, depth = 0): number | undefined {
  return totalSize(fields.map((field) => field.type), tables, depth + 1);
}

function totalSize(types: unknown[], tables: TypeTables, depth: number): number | undefined {
  let total = 0;
  for (const type of types) {
    const size = fixedTypeSize(type, tables, depth);
    if (size === undefined) return undefined;
    total += size;
  }
  return total;
}

/** The names of the keys a struct stores, in it or in a struct inside it: `pubkey` fields, and the 32 bytes of one. */
export function storedKeyNames(fields: IdlFieldFacts[], tables: Pick<IdlFacts, "typeFields">, depth = 0): string[] {
  if (depth > MAX_TYPE_DEPTH) return [];
  return fields.flatMap((field) => {
    const shape = record(field.type);
    const bytes = array(shape?.array);
    if (observationTypeFor(field.type) === "pubkey" || (bytes[0] === "u8" && bytes[1] === 32)) return [field.name.toLowerCase()];
    const inner = shape && "defined" in shape ? definedTypeName(shape.defined) : null;
    return inner ? storedKeyNames(tables.typeFields.get(normalizeIdlName(inner)) ?? [], tables, depth + 1) : [];
  });
}

function variantTypes(raw: unknown): unknown[] {
  return array(record(raw)?.fields).map((field) => record(field)?.type ?? field);
}

/** Riptide observation type for a declared scalar IDL field type. */
export function observationTypeFor(type: unknown): "int" | "uint" | "bool" | "pubkey" | undefined {
  if (typeof type !== "string") return undefined;
  if (type === "bool") return "bool";
  if (type === "pubkey" || type === "publicKey") return "pubkey";
  if (/^i(8|16|32|64|128)$/.test(type)) return "int";
  if (/^u(8|16|32|64|128)$/.test(type)) return "uint";
  return undefined;
}

/** True when the runtime can bind its per-decision amount to this arg. */
export function isRuntimeAmountType(type: unknown): boolean {
  const observation = observationTypeFor(type);
  return observation === "uint" || observation === "int";
}

function scalarSize(type: string): number | undefined {
  switch (type) {
    case "bool":
    case "u8":
    case "i8":
      return 1;
    case "u16":
    case "i16":
      return 2;
    case "u32":
    case "i32":
    case "f32":
      return 4;
    case "u64":
    case "i64":
    case "f64":
      return 8;
    case "u128":
    case "i128":
      return 16;
    case "u256":
    case "i256":
      return 32;
    case "pubkey":
    case "publicKey":
      return 32;
    default:
      return undefined;
  }
}

function definedTypeName(value: unknown): string | null {
  if (typeof value === "string") return value;
  const shape = record(value);
  return shape ? nonEmptyString(shape.name) : null;
}

function fieldFacts(owner: Record<string, unknown>): IdlFieldFacts[] {
  const direct = Array.isArray(owner.fields) ? owner.fields : undefined;
  const nested = record(owner.type);
  const fields = direct ?? (Array.isArray(nested?.fields) ? nested.fields : []);
  return fields.flatMap((entry): IdlFieldFacts[] => {
    const field = record(entry);
    const name = nonEmptyString(field?.name);
    return field && name ? [{ name, type: field.type }] : [];
  });
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}
