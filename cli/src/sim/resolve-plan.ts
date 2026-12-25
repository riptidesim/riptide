// IDL account resolution for the generated instruction builders.
//
// An Anchor IDL declares how most instruction accounts are found: a fixed
// `address`, `pda` seeds (constants, args, other accounts, fields of other
// accounts) and `relations` (`has_one`: this account equals a field of
// another). Given the accounts it cannot derive — the "free" accounts —
// every other account follows from those declarations. This module decides,
// per instruction, which accounts are free and how each of the rest is
// derived, so `render-types.ts` can emit a `resolve` method that fills them.
//
// Every derivation reproduces a declared fact exactly. A seed kind or field
// layout this module cannot reproduce byte-for-byte makes that account free
// instead of guessed, and so does an account seeded by an optional one, which
// may be left out.

import type {
  GenericIdl,
  GenericInstruction,
  GenericInstructionAccount,
  GenericTypeRef,
} from "./idl.js";
import { argLeaves, type ArgLeaf } from "./arg-leaves.js";
import { AccountLayouts } from "./account-layout.js";

export type SeedPart =
  | { kind: "const"; bytes: number[] }
  /** `arg` is the arg's name, or the path of a field in an args struct. */
  | { kind: "arg"; arg: string; type: SeedArgType }
  | { kind: "account"; account: string }
  | { kind: "field"; account: string; offset: number; length: number };

export type SeedArgType = "pubkey" | "u8" | "i8" | "bool" | "string" | "le";

export type ProgramPart =
  | { kind: "self" }
  | { kind: "const"; bytes: number[] }
  | { kind: "account"; account: string };

export type ResolveStep =
  | { account: string; how: "address"; address: string }
  | { account: string; how: "pda"; seeds: SeedPart[]; program: ProgramPart }
  | { account: string; how: "relation"; from: string; offset: number }
  | { account: string; how: "self_program" };

export interface ResolvePlan {
  /** Accounts the caller passes, in IDL order. */
  free: string[];
  /** Derivations in dependency order. */
  steps: ResolveStep[];
}

/** `#[event_cpi]` appends these two; the program checks their addresses and they hold no state. */
const EVENT_AUTHORITY_SEED = "__event_authority";

/** The accounts `#[event_cpi]` added to `instruction`: none, or its event authority and the program itself. */
export function eventCpiAccounts(instruction: GenericInstruction): { authority: string; program: string } | undefined {
  const index = instruction.accounts.findIndex((account) => {
    const seeds = pdaSeeds(account);
    const bytes = seeds?.length === 1 && seeds[0]!.kind === "const" ? byteArray(seeds[0]!.value) : undefined;
    return bytes !== undefined && String.fromCharCode(...bytes) === EVENT_AUTHORITY_SEED;
  });
  const program = instruction.accounts[index + 1];
  return index >= 0 && program?.name === "program"
    ? { authority: instruction.accounts[index]!.name, program: program.name }
    : undefined;
}

/** The resolution plan for one instruction, or `undefined` when it takes no accounts. */
export function planInstructionResolution(
  instruction: GenericInstruction,
  idl: GenericIdl
): ResolvePlan | undefined {
  const accounts = instruction.accounts;
  if (accounts.length === 0) return undefined;

  const layouts = new Layouts(idl);
  const steps: ResolveStep[] = [];
  const known = new Set<string>();
  const free = new Set<string>();

  for (const account of accounts) {
    if (account.address !== undefined) {
      steps.push({ account: account.name, how: "address", address: account.address });
      known.add(account.name);
    }
  }
  const eventProgram = eventCpiAccounts(instruction)?.program;
  const optional = new Set(accounts.filter((account) => account.optional).map((account) => account.name));
  for (const account of accounts) {
    if (known.has(account.name) || account.name === eventProgram) continue;
    if (account.signer || account.optional || !derivableInPrinciple(account, optional)) {
      free.add(account.name);
      known.add(account.name);
    }
  }

  let pending = accounts.filter((account) => !known.has(account.name) && account.name !== eventProgram);
  while (pending.length > 0) {
    let progressed = false;
    for (const account of pending) {
      const step = derive(account, instruction, known, layouts);
      if (step) {
        steps.push(step);
        known.add(account.name);
        progressed = true;
      }
    }
    pending = pending.filter((account) => !known.has(account.name));
    if (!progressed && pending.length > 0) {
      // A cycle: the first remaining account becomes the caller's to pass.
      const first = pending[0]!;
      free.add(first.name);
      known.add(first.name);
      pending = pending.slice(1);
    }
  }

  if (eventProgram !== undefined) steps.push({ account: eventProgram, how: "self_program" });

  return {
    free: accounts.filter((account) => free.has(account.name)).map((account) => account.name),
    steps
  };
}

function derivableInPrinciple(account: GenericInstructionAccount, optional: ReadonlySet<string>): boolean {
  const seeds = pdaSeeds(account);
  const unusable = seeds?.some((seed) => {
    const name = seedAccountName(seed);
    return name === account.name || (name !== undefined && optional.has(name));
  });
  return (seeds !== undefined && !unusable) || account.relations.some((name) => !optional.has(name));
}

function derive(
  account: GenericInstructionAccount,
  instruction: GenericInstruction,
  known: Set<string>,
  layouts: Layouts
): ResolveStep | undefined {
  const pda = derivePda(account, instruction, known, layouts);
  if (pda) return pda;
  for (const from of account.relations) {
    if (!known.has(from)) continue;
    const field = layouts.field(instruction, from, account.name);
    if (field && field.length === 32) {
      return { account: account.name, how: "relation", from, offset: field.offset };
    }
  }
  return undefined;
}

function derivePda(
  account: GenericInstructionAccount,
  instruction: GenericInstruction,
  known: Set<string>,
  layouts: Layouts
): ResolveStep | undefined {
  const raw = record(account.pda);
  const rawSeeds = pdaSeeds(account);
  if (!raw || !rawSeeds) return undefined;

  const seeds: SeedPart[] = [];
  for (const seed of rawSeeds) {
    const part = seedPart(seed, account.name, instruction, known, layouts);
    if (!part) return undefined;
    seeds.push(part);
  }
  const program = programPart(raw.program, account.name, instruction, known);
  if (!program) return undefined;
  return { account: account.name, how: "pda", seeds, program };
}

function seedPart(
  seed: Record<string, unknown>,
  self: string,
  instruction: GenericInstruction,
  known: Set<string>,
  layouts: Layouts
): SeedPart | undefined {
  switch (seed.kind) {
    case "const": {
      const bytes = byteArray(seed.value);
      return bytes ? { kind: "const", bytes } : undefined;
    }
    case "arg": {
      const path = typeof seed.path === "string" ? seed.path : undefined;
      const arg = layouts.argLeaves(instruction).find((candidate) => candidate.path === path);
      const type = arg ? seedArgType(arg.type) : undefined;
      return arg && type ? { kind: "arg", arg: arg.path, type } : undefined;
    }
    case "account": {
      const path = typeof seed.path === "string" ? seed.path : undefined;
      if (!path) return undefined;
      const segments = path.split(".");
      const base = segments[0]!;
      if (base === self || !known.has(base)) return undefined;
      if (segments.length === 1) return { kind: "account", account: base };
      if (segments.length !== 2) return undefined;
      const typeName = typeof seed.account === "string" ? seed.account : undefined;
      const field = layouts.field(instruction, base, segments[1]!, typeName);
      return field ? { kind: "field", account: base, offset: field.offset, length: field.length } : undefined;
    }
    default:
      return undefined;
  }
}

function programPart(
  raw: unknown,
  self: string,
  instruction: GenericInstruction,
  known: Set<string>
): ProgramPart | undefined {
  if (raw === undefined || raw === null) return { kind: "self" };
  const program = record(raw);
  if (!program) return undefined;
  if (program.kind === "const") {
    const bytes = byteArray(program.value);
    return bytes && bytes.length === 32 ? { kind: "const", bytes } : undefined;
  }
  if (program.kind === "account" && typeof program.path === "string" && !program.path.includes(".")) {
    const name = program.path;
    if (name === self || !known.has(name)) return undefined;
    return instruction.accounts.some((account) => account.name === name)
      ? { kind: "account", account: name }
      : undefined;
  }
  return undefined;
}

function seedArgType(type: GenericTypeRef): SeedArgType | undefined {
  if (type === "pubkey" || type === "publicKey") return "pubkey";
  if (type === "u8") return "u8";
  if (type === "i8") return "i8";
  if (type === "bool") return "bool";
  if (type === "string") return "string";
  if (typeof type === "string" && /^[ui](16|32|64|128)$/.test(type)) return "le";
  return undefined;
}

function pdaSeeds(account: GenericInstructionAccount): Record<string, unknown>[] | undefined {
  const seeds = record(account.pda)?.seeds;
  if (!Array.isArray(seeds)) return undefined;
  const parsed = seeds.map(record);
  return parsed.every((seed): seed is Record<string, unknown> => seed !== undefined)
    ? parsed
    : undefined;
}

function seedAccountName(seed: Record<string, unknown>): string | undefined {
  return seed.kind === "account" && typeof seed.path === "string" ? seed.path.split(".")[0] : undefined;
}

/** Field offsets of the account an instruction slot holds, by slot name or seed annotation. */
class Layouts {
  private readonly layouts: AccountLayouts;
  /** Slot name to account type name, from field seeds that annotate it. */
  private readonly slotTypes = new Map<string, string>();

  constructor(private readonly idl: GenericIdl) {
    this.layouts = new AccountLayouts(idl);
    for (const instruction of idl.instructions) {
      for (const account of instruction.accounts) {
        for (const seed of pdaSeeds(account) ?? []) {
          if (seed.kind !== "account" || typeof seed.path !== "string" || typeof seed.account !== "string") continue;
          const base = seed.path.split(".")[0]!;
          if (seed.path.includes(".")) this.slotTypes.set(`${instruction.name}:${base}`, seed.account);
        }
      }
    }
  }

  argLeaves(instruction: GenericInstruction): ArgLeaf[] {
    return argLeaves(instruction.args, this.idl);
  }

  /** Offset and byte length of `field` in the account held by slot `slot`. */
  field(
    instruction: GenericInstruction,
    slot: string,
    field: string,
    typeName?: string
  ): { offset: number; length: number } | undefined {
    const type = typeName ?? this.slotTypes.get(`${instruction.name}:${slot}`) ?? slot;
    const layout = this.layouts.field(type, field);
    return layout === undefined ? undefined : { offset: layout.offset, length: layout.size };
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function byteArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    ? (value as number[])
    : undefined;
}
