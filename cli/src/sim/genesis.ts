// Tick-0 genesis classification for `riptide sim generate`.
//
// `flows.rs::guided_flow` can only drive a program once tick-0 state exists:
// one funded signer per persona agent, and every `[accounts]` entry the mapped
// instructions touch present on-chain at an address the program will accept.
// This module decides, from adapter + IDL facts alone, whether that state is
// *derivable* — and when it is not, names each unresolved seam instead of
// emitting a genesis that guesses.
//
// The rule is deliberately one-sided. A false "not derivable" costs a routing
// hop to the agent skill. A false "derivable" ships a simulation whose tick-0
// state was invented, which is the one failure mode the evidence claim cannot
// survive. Every widening below is a *declared* fact (an adapter `space`, an
// adapter `pda` seed list, an IDL address), never an inference about bytes the
// program expects.

import { accountEntryFor, type AccountDefinition, type Adapter, type InstructionMapping, type PdaDefinition } from "../schemas/adapter.js";
import {
  NO_ANCHOR_FACTS,
  accountsCreatedByInstruction,
  unlistedPdas,
  type AnchorProgramFacts,
  type AnchorTokenFacts,
  type FixedKey,
  type UnlistedPda
} from "./anchor-source.js";
import { actorFillsSignerSeat } from "./signer-seats.js";
import type { GenericIdl, GenericInstruction, GenericInstructionAccount } from "./idl.js";
import { pascalCase, snakeCase } from "./render-types.js";
import { normalizeName } from "./account-layout.js";
import { entrySlots, type EntrySlots } from "./entry-slots.js";
import { eventCpiAccounts, planInstructionResolution } from "./resolve-plan.js";
import { isWellKnownAddress, wellKnownPubkey } from "./well-known.js";

/** Stable seam identifiers consumed by the agent tier; do not rename in place. */
export type GenesisGapKind =
  | "no_mapped_actions"
  | "unresolved_account"
  | "additional_signer"
  | "program_constrained_address"
  | "literal_address"
  | "self_initializing_account"
  | "external_owner"
  | "decoded_account"
  | "agent_scope_mismatch"
  | "cyclic_pda_seeds";

export interface GenesisGap {
  /** Stable, sorted key: `accounts.<name>`, `instructions.<name>`, or `adapter`. */
  seam: string;
  kind: GenesisGapKind;
  /** Adapter/IDL account name when the seam is account-shaped. */
  account?: string;
  /** Mapped instructions blocked by this seam, sorted. */
  instructions: string[];
  reason: string;
  /** Generated file the agent tier must complete. */
  file: string;
  /** Marker to search for inside `file`. */
  marker: string;
}

/** One resolvable seed of an adapter-declared PDA. */
export type GenesisSeed =
  | { form: "literal"; value: string }
  | { form: "pubkey"; base58: string }
  | { form: "program"; base58: string }
  | { form: "adminSigner" }
  | { form: "agentSigner" }
  | { form: "account"; account: string; ident: string };

export interface GenesisAccountStep {
  /** `[accounts].<name>` key. */
  name: string;
  /** Rust ident used by `accounts.rs` / `flows.rs`. */
  ident: string;
  kind: "agent" | "shared";
  space: number;
  /**
   * `pda` derives the address from adapter-declared seeds; `synthetic` derives a
   * deterministic placeholder from the program id when nothing constrains the
   * address.
   */
  address:
    | { form: "pda"; seeds: GenesisSeed[]; programBase58?: string }
    | { form: "synthetic" };
  /** True when a seed makes the address per-agent (`signer:agent`). */
  perAgent: boolean;
}

export interface GenesisPlan {
  kind: "derived" | "gaps";
  /** Creation order; `account:` seeds resolve before their dependents. */
  accounts: GenesisAccountStep[];
  gaps: GenesisGap[];
}

const FLOWS_FILE = "src/flows.rs";
/** Generated from the adapter on every generate: fixed in the adapter, not here. */
const EXECUTOR_FILE = "src/executor.rs";

/** Every marker below is a literal string the generated `flows.rs` contains. */
const GENESIS_MARKER = "pub fn init";

export function planGenesis(adapter: Adapter, idl: GenericIdl, anchor: AnchorProgramFacts = NO_ANCHOR_FACTS): GenesisPlan {
  const mapped = mappedInstructions(adapter, idl);
  if (Object.keys(adapter.personas).length === 0 || mapped.length === 0) {
    return {
      kind: "gaps",
      accounts: [],
      gaps: sortGaps([
        {
          seam: "adapter",
          kind: "no_mapped_actions",
          instructions: [],
          reason:
            "the adapter declares no `[personas]` or no `[[instructions]]` mapping that resolves against the IDL, so there is no action space to drive and no genesis to derive",
          file: FLOWS_FILE,
          marker: "pub fn guided_flow"
        }
      ])
    };
  }

  // From the program source: a data account a mapped instruction creates is
  // the program's to create (pre-creating it would make that create fail on the
  // discriminator); one only an unmapped instruction creates is set up by
  // calling it. A token account is the exception: the program creates it
  // empty, an existing one passes `init_if_needed`, and a persona that spends
  // from it needs a funded one, so it stays a gap.
  const mappings = new Map(mapped.map((entry) => [normalizeName(entry.idl.name), entry.mapping]));
  const createdByMapped = new Map<string, string[]>();
  const creators = new Map<string, string[]>();
  for (const [instruction, accounts] of accountsCreatedByInstruction(anchor)) {
    const mapping = mappings.get(normalizeName(instruction));
    const into = mapping ? createdByMapped : creators;
    for (const slot of accounts) {
      const account = mapping ? accountEntryFor(mapping, slot) : slot;
      into.set(account, [...(into.get(account) ?? []), instruction].sort());
    }
  }

  const gaps = new Map<string, GenesisGap>();
  const tokens = new Map<string, AnchorTokenFacts>();
  // Another instruction may give this name to a different token account: a mapped one speaks first.
  const isMapped = ([name]: readonly [string, unknown]) => mappings.has(normalizeName(name));
  const read = [...anchor.instructions];
  for (const [, fields] of [...read.filter(isMapped), ...read.filter((entry) => !isMapped(entry))]) {
    for (const field of fields) if (field.token && !tokens.has(field.name)) tokens.set(field.name, field.token);
  }
  // Where entries share a slot name, or an entry fills a slot of another name,
  // only the instructions that use the entry say what it holds.
  const slots = entrySlots(adapter, idl);
  const entryTokens = new Map<string, AnchorTokenFacts>();
  const addresses = new Map<string, FixedKey>();
  for (const { mapping, idl: instruction } of mapped) {
    const factsOf = <T>(facts: ReadonlyMap<string, readonly T[]>) => [...facts].find(([name]) => normalizeName(name) === normalizeName(instruction.name))?.[1] ?? [];
    const fields = factsOf(anchor.instructions);
    for (const fixed of factsOf(anchor.fixed)) {
      if (fixed.address !== undefined && !fixed.path.includes(".")) addresses.set(accountEntryFor(mapping, fixed.path), fixed);
    }
    for (const { name: slot } of instruction.accounts) {
      const entry = accountEntryFor(mapping, slot);
      const token = entry !== slot || slots.isShared(slot) ? fields.find((field) => field.name === slot)?.token : undefined;
      if (token && !entryTokens.has(entry)) entryTokens.set(entry, token);
    }
  }
  const pdas = unlistedPdas(anchor, (instruction, account) =>
    idl.instructions.some(
      (entry) =>
        normalizeName(entry.name) === normalizeName(instruction) &&
        entry.accounts.some((slot) => normalizeName(slot.name) === normalizeName(account) && slot.pda !== undefined)
    )
  );
  const signers = new Set(mapped.flatMap((entry) => entry.idl.accounts.filter((account) => account.signer).map((account) => account.name)));

  const addGap = (raw: Omit<GenesisGap, "instructions">, instruction?: string): void => {
    const gap = withSourceFacts(raw, { creators, createdByMapped, tokens, signers, pdas, entryTokens, addresses, slots });
    const existing = gaps.get(gap.seam);
    if (!existing) {
      gaps.set(gap.seam, { ...gap, instructions: instruction ? [instruction] : [] });
      return;
    }
    if (instruction && !existing.instructions.includes(instruction)) {
      existing.instructions.push(instruction);
      existing.instructions.sort();
    }
  };

  // Adapter accounts actually reached by a mapped instruction. Declared-but-
  // unreached accounts are not genesis blockers: nothing signs for them.
  const reached = new Map<string, AccountDefinition>();
  const reachedBy = new Map<string, string[]>();

  for (const entry of mapped) {
    let signerSeen = false;
    // Accounts the generated executor derives through `resolve`: their address
    // is settled, so only their tick-0 existence is a setup question.
    const plan = planInstructionResolution(entry.idl, idl);
    const derived = new Set(
      plan ? entry.idl.accounts.map((account) => account.name).filter((name) => !plan.free.includes(name)) : []
    );
    const event = eventCpiAccounts(entry.idl);
    for (const account of entry.idl.accounts) {
      if (account.name === event?.authority || account.name === event?.program) continue;
      const bound = accountEntryFor(entry.mapping, account.name);
      if (account.signer !== true && createdByMapped.has(bound) && !entryTokens.has(bound) && !tokens.has(account.name)) continue;
      const classification = classifyInstructionAccount(account, bound, adapter, signerSeen, derived.has(account.name));
      if (classification.consumedSigner) signerSeen = true;
      if (classification.gap) {
        addGap(withResolveRoute(classification.gap, account.name, idl), entry.ixName);
        continue;
      }
      const name = classification.adapterAccount;
      if (name === undefined) continue;
      reached.set(name, adapter.accounts[name]!);
      const callers = reachedBy.get(name) ?? [];
      if (!callers.includes(entry.ixName)) callers.push(entry.ixName);
      reachedBy.set(name, callers.sort());
    }
  }

  // A reached account whose PDA seeds name another adapter account drags that
  // account into genesis too: its address is needed to derive this one.
  addSeedReferencedAccounts(reached, adapter);

  for (const [name, definition] of [...reached.entries()].sort(byKey)) {
    const gap = classifyAdapterAccount(name, definition, idl);
    if (!gap) continue;
    for (const instruction of reachedBy.get(name) ?? [""]) {
      addGap(gap, instruction || undefined);
    }
  }

  if (gaps.size > 0) {
    // One account the adapter declares under two names must not be created twice.
    const twins = (entry: string) =>
      [...reached.keys()].filter(
        (other) =>
          other !== entry &&
          slots.slotsOf(other).some((slot) => slots.slotsOf(entry).includes(slot)) &&
          JSON.stringify(reached.get(other)) === JSON.stringify(reached.get(entry))
      );
    const all = [...gaps.values()].map((gap) => {
      const same = gap.account !== undefined && reached.has(gap.account) ? twins(gap.account).sort() : [];
      return same.length === 0
        ? gap
        : { ...gap, reason: `${gap.reason}. ${same.map((name) => `\`${name}\``).join(", ")} ${same.length > 1 ? "fill" : "fills"} the same slot in other instructions: if the program means one account, create it once and use its address for each name` };
    });
    return { kind: "gaps", accounts: [], gaps: sortGaps(all) };
  }

  const ordered = orderAccountSteps(reached, adapter);
  if ("gap" in ordered) {
    return { kind: "gaps", accounts: [], gaps: sortGaps([ordered.gap]) };
  }
  return { kind: "derived", accounts: ordered.steps, gaps: [] };
}

interface MappedInstruction {
  ixName: string;
  mapping: InstructionMapping;
  idl: GenericInstruction;
}

/** The IDL instruction whose generated `resolve` derives `account` from the fewest free accounts. */
export function resolveRouteFor(
  account: string,
  idl: GenericIdl
): { instruction: string; free: string[] } | undefined {
  let best: { instruction: string; free: string[] } | undefined;
  for (const instruction of idl.instructions) {
    const plan = planInstructionResolution(instruction, idl);
    if (!plan?.steps.some((step) => step.account === account)) continue;
    if (!best || plan.free.length < best.free.length) best = { instruction: instruction.name, free: plan.free };
  }
  return best;
}

/**
 * A program-derived account some instruction's generated `resolve` derives
 * from the IDL: say which, so the agent authors setup with it instead of
 * copying the seeds into the adapter.
 */
// What the program source adds to a gap: the instruction that creates the
// account, else the runtime helper that creates a mint or token account.
function withSourceFacts(
  gap: Omit<GenesisGap, "instructions">,
  source: {
    creators: ReadonlyMap<string, string[]>;
    createdByMapped: ReadonlyMap<string, string[]>;
    tokens: ReadonlyMap<string, AnchorTokenFacts>;
    signers: ReadonlySet<string>;
    pdas: ReadonlyMap<string, UnlistedPda>;
    /** What the entries that share a slot name, or have another name than their slot, hold. */
    entryTokens: ReadonlyMap<string, AnchorTokenFacts>;
    /** The constant the source fixes an entry's address to. */
    addresses: ReadonlyMap<string, FixedKey>;
    slots: EntrySlots;
  }
): Omit<GenesisGap, "instructions"> {
  const account = gap.account;
  if (account === undefined || gap.kind === "additional_signer") return gap;
  // A slot name that stands for several entries says nothing about one of them.
  const own = source.slots.slotsOf(account).filter((name) => !source.slots.isShared(name));
  const slot = own.find((name) => source.pdas.has(name) || source.creators.has(name)) ?? own[0];
  const pda = slot === undefined ? undefined : source.pdas.get(slot);
  if (pda && slot !== undefined) {
    const { pdas, creators, ...rest } = source;
    const by = creators.get(slot) ?? pda.sameAs.flatMap((other) => creators.get(other) ?? []).slice(0, 1);
    const inner = withSourceFacts(gap, {
      ...rest,
      pdas: new Map(),
      // Its token facts would say to create it at a fresh address.
      tokens: new Map(),
      entryTokens: new Map(),
      creators: by.length > 0 ? new Map([[slot, by]]) : new Map()
    });
    const twins = pda.sameAs.length > 0 ? `, the same account as ${pda.sameAs.map((other) => `\`${other}\``).join(", ")}` : "";
    return {
      ...inner,
      reason: `\`${account}\` is the PDA of \`${pda.seeds}\`${twins}. The IDL leaves its seeds out: derive the address in \`init\`, and insert it for \`${account}\`. ${inner.reason}`
    };
  }
  const by = slot === undefined ? undefined : source.creators.get(slot);
  if (by) {
    const names = by.map((name) => `\`${name}\``).join(" or ");
    return {
      ...gap,
      reason: `${names} creates it (the adapter does not map ${by.length > 1 ? "them" : "it"}): call ${names} in \`init\` at tick 0 so the program writes its own data, rather than allocating the account by hand. Otherwise: ${gap.reason}`
    };
  }
  const token = source.entryTokens.get(account) ?? (slot === undefined ? undefined : source.tokens.get(slot));
  if (!token) return gap;
  if (token.kind === "mint") {
    const fixed = source.addresses.get(account);
    const where = fixed ? `at \`${fixed.address}\`, the \`${fixed.constant}\` the source requires` : "at a fresh address";
    return {
      ...gap,
      reason: `\`${account}\` is an SPL token mint the program never creates: create it in \`init\` with \`sim.world.spl_mint(address, mint_authority, supply, decimals)\` ${where}, and use that address wherever an instruction takes \`${account}\``
    };
  }
  const owner = token.authority ? `\`${token.authority}\`'s` : "an";
  const ofMint = token.mint ? ` for \`${token.mint}\`` : "";
  const emptyBy = source.createdByMapped.get(account);
  const origin = emptyBy
    ? `${emptyBy.map((name) => `\`${name}\``).join(" or ")} creates it empty when missing, so for a balance to move`
    : "the program never creates it";
  if (token.associated) {
    const forWhom =
      token.authority && source.signers.has(token.authority)
        ? `give each persona actor one (\`${token.authority}\` is the signer)`
        : `create it for \`${token.authority ?? "its owner"}\``;
    return {
      ...gap,
      reason: `\`${account}\` is ${owner} associated token account${ofMint}; ${origin}: in \`init\`, ${forWhom} with \`sim.world.spl_associated_token_account(owner, mint, amount)\`, holding what the persona will move; it lands at the address \`resolve\` derives`
    };
  }
  return {
    ...gap,
    reason: `\`${account}\` is ${owner} SPL token account${ofMint}; ${origin}: create it in \`init\` with \`sim.world.spl_token_account(address, mint, authority, amount)\``
  };
}

function withResolveRoute(gap: Omit<GenesisGap, "instructions">, slot: string, idl: GenericIdl): Omit<GenesisGap, "instructions"> {
  if (gap.kind !== "program_constrained_address" || gap.account === undefined) return gap;
  const route = resolveRouteFor(slot, idl);
  if (!route) return gap;
  const free = route.free.length > 0 ? route.free.map((name) => `\`${name}\``).join(", ") : "nothing";
  return {
    ...gap,
    reason:
      `the IDL constrains \`${slot}\` (PDA seeds or a \`has_one\` relation), and ` +
      `\`types::${snakeCase(route.instruction)}(program_id).resolve(&sim.world, ${pascalCase(route.instruction)}Free { ... })\` derives it from the IDL ` +
      `given ${free}; author the tick-0 setup with it and read it back with \`resolved_accounts()?.${snakeCase(slot)}.pubkey\`, ` +
      `or declare \`[accounts.${gap.account}].pda\` seeds`
  };
}


function mappedInstructions(adapter: Adapter, idl: GenericIdl): MappedInstruction[] {
  const mapped: MappedInstruction[] = [];
  for (const ixName of Object.keys(adapter.instructions).sort()) {
    const idlInstruction = idl.instructions.find(
      (ix) => normalizeName(ix.name) === normalizeName(ixName)
    );
    if (idlInstruction) mapped.push({ ixName, mapping: adapter.instructions[ixName]!, idl: idlInstruction });
  }
  return mapped;
}

interface AccountClassification {
  consumedSigner: boolean;
  /** Set when the account resolves to an `[accounts]` entry that genesis must create. */
  adapterAccount?: string;
  gap?: Omit<GenesisGap, "instructions">;
}

/**
 * Mirrors `render-flows.ts::resolveOneAccount` resolution order so a "derivable"
 * verdict means every `AccountMeta` the executor emits points at an address
 * genesis actually produced.
 */
function classifyInstructionAccount(
  account: GenericInstructionAccount,
  /** The `[accounts]` entry the mapping fills this slot from. */
  name: string,
  adapter: Adapter,
  signerSeen: boolean,
  derivedByResolve: boolean
): AccountClassification {
  if (account.signer) {
    // The actor (created and funded by genesis) fills every seat it can sign;
    // see signer-seats.ts. Any other seat needs a key genesis cannot invent.
    if (actorFillsSignerSeat(account, { firstSignerSeen: signerSeen, declaredByAdapter: account.name in adapter.accounts })) {
      return { consumedSigner: true };
    }
    if (account.leftOut && !(account.name in adapter.accounts)) return { consumedSigner: false };
    const why = (account.relations ?? []).length > 0
      ? `the IDL ties it to stored state (\`has_one\` relation to ${account.relations!.map((name) => `\`${name}\``).join(", ")}), so it must be the key the program stored`
      : "the adapter declares it as an account, which has no keypair to sign with";
    return {
      consumedSigner: false,
      gap: {
        seam: `accounts.${account.name}`,
        kind: "additional_signer",
        account: account.name,
        reason: `IDL account \`${account.name}\` is a signer seat the persona actor cannot fill: ${why}; register that keypair in tick-0 setup and sign this instruction with it in a hand-authored flow`,
        file: EXECUTOR_FILE,
        marker: "fn execute"
      }
    };
  }

  const definition = adapter.accounts[name];
  if (definition) {
    if (definition.address !== undefined) {
      if (isWellKnownAddress(definition.address)) return { consumedSigner: false };
      return {
        consumedSigner: false,
        gap: literalAddressGap(name, definition.address)
      };
    }
    if (account.programConstrainedAddress && definition.pda === undefined) {
      return {
        consumedSigner: false,
        gap: {
          seam: `accounts.${name}`,
          kind: "program_constrained_address",
          account: name,
          reason: `the IDL constrains \`${account.name}\` to a program-derived address but the adapter declares no \`[accounts.${name}].pda\` seeds; genesis cannot reproduce the address the program will check`,
          file: FLOWS_FILE,
          marker: GENESIS_MARKER
        }
      };
    }
    return { consumedSigner: false, adapterAccount: name };
  }

  if (account.address !== undefined) {
    if (isWellKnownAddress(account.address)) return { consumedSigner: false };
    return { consumedSigner: false, gap: literalAddressGap(account.name, account.address) };
  }

  if (wellKnownPubkey(account.name) !== undefined) return { consumedSigner: false };

  if (account.leftOut) return { consumedSigner: false };

  if (derivedByResolve) {
    return {
      consumedSigner: false,
      gap: {
        seam: `accounts.${account.name}`,
        kind: "program_constrained_address",
        account: account.name,
        reason: `the generated executor derives \`${account.name}\` through \`resolve\` from the IDL, but nothing creates it at tick 0`,
        file: FLOWS_FILE,
        marker: GENESIS_MARKER
      }
    };
  }

  return {
    consumedSigner: false,
    gap: {
      seam: `accounts.${account.name}`,
      kind: "unresolved_account",
      account: account.name,
      reason: `IDL account \`${account.name}\` is not declared under \`[accounts]\`, is not the persona signer seat, and is not a well-known program or sysvar; declare it under \`[accounts]\` in the adapter and rerun \`riptide sim generate\``,
      file: EXECUTOR_FILE,
      marker: `TODO(account): \`${account.name}\``
    }
  };
}

function literalAddressGap(name: string, address: string): Omit<GenesisGap, "instructions"> {
  return {
    seam: `accounts.${name}`,
    kind: "literal_address",
    account: name,
    reason: `account \`${name}\` is pinned to the literal address \`${address}\`; genesis can reproduce the address but not its on-chain contents — supply a \`[[sim.accounts]]\` snapshot in Riptide.toml or author the account bytes`,
    file: FLOWS_FILE,
    marker: GENESIS_MARKER
  };
}

/**
 * Genesis allocates an `[accounts]` entry as a program-owned, zero-initialized
 * account of its declared `space` — the same tick-0 shape the adapter model
 * already promises. These are the cases where those zero bytes would be a guess
 * rather than the declared starting state.
 */
function classifyAdapterAccount(
  name: string,
  definition: AccountDefinition,
  idl: GenericIdl
): Omit<GenesisGap, "instructions"> | undefined {
  if (definition.owner !== undefined) {
    return {
      seam: `accounts.${name}`,
      kind: "external_owner",
      account: name,
      reason: `account \`${name}\` declares an external \`owner\`; its bytes belong to a sibling program, so genesis cannot allocate it as state of the program under test`,
      file: FLOWS_FILE,
      marker: GENESIS_MARKER
    };
  }
  if (definition.decoder !== undefined) {
    return {
      seam: `accounts.${name}`,
      kind: "decoded_account",
      account: name,
      reason: `account \`${name}\` declares a \`decoder\` (SPL preset or explicit layout), so it carries a foreign layout whose tick-0 field values — mint, authority, balance — are a scenario choice, not a derivable fact`,
      file: FLOWS_FILE,
      marker: GENESIS_MARKER
    };
  }
  // The executor reads a `kind = "agent"` account with `.agent(idx)` and a shared
  // one by name, so the address's scope has to match its declared kind. A
  // mismatch would either collapse the per-agent roster onto one address or look
  // up a name genesis never inserted.
  if (definition.pda !== undefined) {
    const seedPerAgent = definition.pda.seeds.includes("signer:agent");
    if (definition.kind === "agent" && !seedPerAgent) {
      return {
        seam: `accounts.${name}`,
        kind: "agent_scope_mismatch",
        account: name,
        reason: `account \`${name}\` is \`kind = "agent"\` but its \`pda\` seeds contain no \`signer:agent\`, so every agent would resolve to the same address; genesis will not silently collapse the per-agent roster`,
        file: FLOWS_FILE,
        marker: GENESIS_MARKER
      };
    }
    if (definition.kind === "shared" && seedPerAgent) {
      return {
        seam: `accounts.${name}`,
        kind: "agent_scope_mismatch",
        account: name,
        reason: `account \`${name}\` is \`kind = "shared"\` but its \`pda\` seeds include \`signer:agent\`, so the address is per-agent while the executor looks it up as one shared address`,
        file: FLOWS_FILE,
        marker: GENESIS_MARKER
      };
    }
  }
  if (hasAccountDiscriminator(idl, definition.idl_type ?? name)) {
    return {
      seam: `accounts.${name}`,
      kind: "self_initializing_account",
      account: name,
      reason: `the IDL declares an 8-byte account discriminator for \`${name}\`, so the program initializes it itself; a zero-filled allocation would fail its own discriminator check`,
      file: FLOWS_FILE,
      marker: GENESIS_MARKER
    };
  }
  return undefined;
}

function hasAccountDiscriminator(idl: GenericIdl, name: string): boolean {
  const target = normalizeName(name);
  const account = idl.accounts.find((entry) => normalizeName(entry.name) === target);
  return account?.discriminator !== undefined && account.discriminator.length > 0;
}

/**
 * Order the creation steps so an `account:<name>` PDA seed resolves after the
 * account it names. A cycle is unresolvable and reported as one seam.
 */
function orderAccountSteps(
  reached: Map<string, AccountDefinition>,
  adapter: Adapter
): { steps: GenesisAccountStep[] } | { gap: GenesisGap } {
  const pending = new Map<string, GenesisAccountStep>();
  for (const [name, definition] of [...reached.entries()].sort(byKey)) {
    pending.set(name, accountStep(name, definition, adapter));
  }

  const steps: GenesisAccountStep[] = [];
  const placed = new Set<string>();
  while (pending.size > 0) {
    const ready = [...pending.values()].filter((step) =>
      accountSeedDependencies(step).every((dep) => placed.has(dep) || !pending.has(dep))
    );
    if (ready.length === 0) {
      const stuck = [...pending.keys()].sort();
      return {
        gap: {
          seam: `accounts.${stuck[0]}`,
          kind: "cyclic_pda_seeds",
          account: stuck[0],
          instructions: [],
          reason: `PDA seeds form a cycle across ${JSON.stringify(stuck)}; no creation order derives every address`,
          file: FLOWS_FILE,
          marker: GENESIS_MARKER
        }
      };
    }
    for (const step of ready) {
      pending.delete(step.name);
      placed.add(step.name);
      steps.push(step);
    }
  }

  // A shared address cannot be derived from a per-agent one: genesis emits every
  // shared account before the per-agent loop, so the dependency has no single
  // value at that point.
  const byName = new Map(steps.map((step) => [step.name, step]));
  for (const step of steps) {
    if (step.perAgent) continue;
    for (const dep of accountSeedDependencies(step)) {
      if (byName.get(dep)?.perAgent !== true) continue;
      return {
        gap: {
          seam: `accounts.${step.name}`,
          kind: "agent_scope_mismatch",
          account: step.name,
          instructions: [],
          reason: `shared account \`${step.name}\` derives its PDA from per-agent account \`${dep}\`, so it has one address per agent rather than one shared address`,
          file: FLOWS_FILE,
          marker: GENESIS_MARKER
        }
      };
    }
  }
  return { steps };
}

function addSeedReferencedAccounts(
  reached: Map<string, AccountDefinition>,
  adapter: Adapter
): void {
  const queue = [...reached.keys()];
  while (queue.length > 0) {
    const definition = adapter.accounts[queue.pop()!];
    for (const seed of definition?.pda?.seeds ?? []) {
      if (!seed.startsWith("account:")) continue;
      const referenced = seed.slice("account:".length);
      const referencedDefinition = adapter.accounts[referenced];
      if (referencedDefinition === undefined || reached.has(referenced)) continue;
      reached.set(referenced, referencedDefinition);
      queue.push(referenced);
    }
  }
}

function accountSeedDependencies(step: GenesisAccountStep): string[] {
  if (step.address.form !== "pda") return [];
  return step.address.seeds
    .filter((seed): seed is Extract<GenesisSeed, { form: "account" }> => seed.form === "account")
    .map((seed) => seed.account);
}

function accountStep(
  name: string,
  definition: AccountDefinition,
  adapter: Adapter
): GenesisAccountStep {
  return {
    name,
    ident: rustIdent(name),
    kind: definition.kind,
    space: definition.space,
    address: definition.pda
      ? pdaAddress(definition.pda, adapter)
      : ({ form: "synthetic" } as const),
    // `classifyAdapterAccount` already rejected any account whose seed scope
    // disagrees with its declared kind, so kind is the scope.
    perAgent: definition.kind === "agent"
  };
}

function pdaAddress(
  pda: PdaDefinition,
  adapter: Adapter
): { form: "pda"; seeds: GenesisSeed[]; programBase58?: string } {
  const seeds = pda.seeds.map((seed) => parseSeed(seed, adapter));
  const program = pda.program;
  const programBase58 =
    program === undefined || program === "self"
      ? undefined
      : (wellKnownPubkey(program) ?? program);
  return { form: "pda", seeds, programBase58 };
}

// Seed grammar validated by `schemas/adapter.ts::validatePdaSeed`, so every
// branch below is reachable only for a seed that already passed validation.
function parseSeed(seed: string, adapter: Adapter): GenesisSeed {
  const sep = seed.indexOf(":");
  const kind = seed.slice(0, sep);
  const value = seed.slice(sep + 1);
  switch (kind) {
    case "literal":
      return { form: "literal", value };
    case "pubkey":
      return { form: "pubkey", base58: value };
    case "program":
      return { form: "program", base58: value === "self" ? "self" : (wellKnownPubkey(value) ?? value) };
    case "signer":
      return value === "admin" ? { form: "adminSigner" } : { form: "agentSigner" };
    default: {
      // `account:<name>`; validation allows a well-known alias here too.
      const wellKnown = wellKnownPubkey(value);
      if (wellKnown !== undefined && adapter.accounts[value] === undefined) {
        return { form: "pubkey", base58: wellKnown };
      }
      return { form: "account", account: value, ident: rustIdent(value) };
    }
  }
}

/** Sorted by seam and re-keyed in declaration order so the JSON bytes are stable. */
function sortGaps(gaps: GenesisGap[]): GenesisGap[] {
  return [...gaps]
    .sort((a, b) => (a.seam < b.seam ? -1 : a.seam > b.seam ? 1 : 0))
    .map((gap) => normalizeGap(gap));
}

export function normalizeGap(gap: GenesisGap): GenesisGap {
  const normalized: GenesisGap = {
    seam: gap.seam,
    kind: gap.kind,
    instructions: [...gap.instructions].sort(),
    reason: gap.reason,
    file: gap.file,
    marker: gap.marker
  };
  if (gap.account !== undefined) {
    return {
      seam: normalized.seam,
      kind: normalized.kind,
      account: gap.account,
      instructions: normalized.instructions,
      reason: normalized.reason,
      file: normalized.file,
      marker: normalized.marker
    };
  }
  return normalized;
}

function byKey(a: [string, unknown], b: [string, unknown]): number {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
}


function rustIdent(value: string): string {
  const ident = value
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  const safe = ident.length > 0 ? ident : "field";
  return RUST_KEYWORDS.has(safe) ? `${safe}_` : safe;
}

const RUST_KEYWORDS = new Set([
  "as", "break", "const", "continue", "crate", "else", "enum", "extern", "false", "fn",
  "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub",
  "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true",
  "type", "unsafe", "use", "where", "while", "async", "await", "dyn"
]);
