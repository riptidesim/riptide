// What each account of an instruction is, and how init knows.
//
// Each account names the place that declares it, in the IDL or the program
// source: a fixed address, PDA seeds, a relation, a constraint, a Rust type.
// That says what the program declares, not that no other account would pass. One
// read into a name or into the absence of a constraint, or resting on something
// not declared (`settled`), is a guess, and says so wherever it is shown. A slot neither covers stays unresolved with its reason: a
// missing mapping costs the agent a line, a wrong one costs it a run.
//
// Which account of its kind a slot takes is its identity (account-identity.ts):
// the values the source fixes it to. One the source leaves open is ambiguous,
// and is never mapped, however few accounts there are to choose from.

import {
  observationTypeFor,
  storedKeyNames,
  type IdlAccountFacts,
  type IdlAccountSlot,
  type IdlFacts,
  type IdlInstructionFacts,
  type IdlSeed
} from "./idl-facts.js";
import { unlistedPdas, type AnchorAccountField, type AnchorProgramFacts, type SeedPart, type UnlistedPda } from "../sim/anchor-source.js";
import { WELL_KNOWN_PUBKEYS, wellKnownPubkey } from "../sim/well-known.js";
import { actorSlot, base, identity, IdentityReader, lookup, sameName, shownKey, unfixed, type AccountIdentity, type KeyValue, type SlotSeeds } from "./account-identity.js";

/** Where the IDL, not a line of source, declares it. */
const IN_IDL = "the IDL";

/**
 * Why init says what it says of an account, and where that is declared. It is a
 * guess when no place declares it, or when it rests on something none does.
 */
export type Grounds = { guess: false; basis: string; at: string } | { guess: true; basis: string; at?: string };

function grounds(guess: boolean, basis: string, at: string | undefined): Grounds {
  return !guess && at !== undefined ? { guess, basis, at } : { guess: true, basis, ...(at === undefined ? {} : { at }) };
}

/** `from programs/bank/src/lib.rs:41: ...`, as every reader of an adapter sees it. */
export function evidenceLine({ guess, basis, at }: Grounds): string {
  return `${guess ? "a guess to check: " : ""}${at === undefined ? "" : `from ${at}: `}${basis}`;
}

/** What an `[accounts.<slot>]` entry must say for a slot to be filled by it. */
export interface AccountRole {
  kind: "agent" | "shared";
  /** The IDL account type held, or an SPL preset, or a fixed address. */
  holds: { idlType: string } | { decoder: "spl_token_account" | "spl_mint" } | { address: string };
  /** Which account of that kind it is, as the source says. */
  is: AccountIdentity;
}

export type SlotMapping = Grounds & {
  slot: string;
  how: "actor" | "address" | "program" | "derived" | "left_out" | "account";
  /** Set for `how: "account"`. */
  role?: AccountRole;
  /** The `[accounts]` entry that fills the slot; set once init has named the entries. */
  entry?: string;
};

export interface SlotProblem {
  slot: string;
  reason: string;
  /** What it holds, when only whose it is stays open. */
  holds?: AccountRole["holds"];
  /** No `[accounts]` entry can fill it: the generated sim does not sign for it. */
  unfillable?: true;
}

export interface InstructionAccounts {
  mappings: SlotMapping[];
  problems: SlotProblem[];
  /** Why no persona may send it, whatever its accounts are. */
  withheld?: { reason: string; next: string };
}

const SETUP_NEXT = "call it in tick-0 setup or from a hand-authored flow, not as a persona action";

const TOKEN_ACCOUNT = { decoder: "spl_token_account" } as const;
const UNNAMED_MINT = "is a token account whose mint the source does not name";

/** More readings than this for one instruction, and init stops. The largest real program tried takes 33. */
const MAX_READINGS = 2500;
class TooManyLinks extends Error {}

/** Fields that make an account one user's. `authority` alone does not: shared state stores one too. */
const OWNER_FIELDS = new Set(["owner", "user", "trader", "player", "wallet", "delegate", "borrower", "depositor", "staker"]);
const PRIVILEGED_NAME = /(^|_)(admin|operator|manager|governance|guardian|curator|deployer|multisig|council)(_|$)/;
const SERVICE_NAME = /(^|_)(keeper|crank|cranker|liquidator|relayer|bot|filler|executor)(_|$)/;
const SHARED_TOKEN_NAME = /(^|_)(vault|reserve|treasury|pool|escrow|fees?|insurance)(_|$)/;
const PROGRAM_ADDRESSES: Record<string, string> = {
  Token: WELL_KNOWN_PUBKEYS.token!,
  TokenInterface: WELL_KNOWN_PUBKEYS.token!,
  Token2022: WELL_KNOWN_PUBKEYS.token_2022!,
  System: WELL_KNOWN_PUBKEYS.system!,
  AssociatedToken: WELL_KNOWN_PUBKEYS.associated_token!
};

interface TypeUsage {
  seeded: boolean;
  /** Every one the IDL seeds is seeded by constants. */
  singleton: boolean;
  /** The seeds of the only one there is: no instruction takes or creates one anywhere else. */
  only?: SlotSeeds;
  perUser: boolean;
  opaque: boolean;
  usedUntied: boolean;
}

/** Whose an account is: a persona's own, or one all of them use. */
type Whose = { kind: AccountRole["kind"]; guess: boolean };

export class AccountEvidence {
  /** Per IDL type name, what every instruction's seeds and ties say about whose it is. */
  private readonly usage = new Map<string, TypeUsage>();
  /** The accounts being followed. One that leads back to itself says nothing more. */
  private readonly following = new Set<string>();
  /** Which of them the current account led back to: its answer then holds only from there. */
  private ledBack = new Set<string>();
  /** How many accounts and keys were read for the current instruction. */
  private readings = 0;
  private readonly known = new Map<string, { whose: Whose | undefined; ledBack: ReadonlySet<string> }>();

  /** PDAs the source seeds and the IDL leaves out, by slot name. */
  readonly pdas: ReadonlyMap<string, UnlistedPda>;

  private readonly identities: IdentityReader;

  constructor(
    private readonly facts: IdlFacts,
    private readonly source: AnchorProgramFacts
  ) {
    this.pdas = unlistedPdas(source, (instruction, account) =>
      facts.instructions.some((entry) => sameName(entry.name, instruction) && entry.accounts.some((slot) => sameName(slot.name, account) && slot.seeds !== undefined))
    );
    this.identities = new IdentityReader(source, (instruction, slot) => {
      const listed = instruction.accounts.find((account) => account.name === slot);
      const data = listed && this.dataType(instruction, listed);
      const seeds = listed && (this.seeds(instruction, listed) ?? (data?.guess === false ? this.usage.get(data.type.name)?.only : undefined));
      return { isToken: this.field(instruction, slot)?.token !== undefined, type: data?.type.name, address: listed?.address, seeds };
    }, () => this.spend());
    for (const account of facts.accounts) this.usage.set(account.name, this.typeUsage(account));
  }

  instruction(instruction: IdlInstructionFacts): InstructionAccounts {
    this.readings = 0;
    try {
      return this.read(instruction);
    } catch (error) {
      if (!(error instanceof TooManyLinks)) throw error;
      this.following.clear();
      return {
        mappings: [],
        problems: [],
        withheld: {
          reason: "its accounts name each other in more ways than init follows",
          next: "add its `[instructions]` entry by hand, with an `[accounts]` entry for each account"
        }
      };
    }
  }

  private spend(): void {
    this.readings += 1;
    if (this.readings > MAX_READINGS) throw new TooManyLinks();
  }

  private read(instruction: IdlInstructionFacts): InstructionAccounts {
    const withheld =
      this.unknownStruct(instruction) ??
      this.signsAsNewAccount(instruction) ??
      this.privilegedSigner(instruction) ??
      this.createsOnce(instruction) ??
      (instruction.returns && instruction.accounts.every((slot) => !slot.writable)
        ? { reason: "returns a value and writes no account, so a persona sending it changes nothing", next: "read it from a hand-authored flow if a check needs it" }
        : undefined);

    const mappings: SlotMapping[] = [];
    const problems: SlotProblem[] = [];
    for (const slot of instruction.accounts) {
      const found = this.slot(slot, instruction);
      if ("reason" in found) problems.push(found);
      else mappings.push(this.fromThisProgram(this.withUnlistedSeeds(instruction, found)));
    }
    return { mappings, problems, ...(withheld ? { withheld } : {}) };
  }

  /**
   * The one place a declared account becomes a guess: when something it rests
   * on is not settled for this instruction or is itself a guess, or the account
   * has a check of its own that init does not read.
   */
  private settled(instruction: IdlInstructionFacts, mapping: SlotMapping, ...rests: Array<KeyValue | undefined>): SlotMapping {
    const check = this.ownCheck(instruction, mapping.slot);
    const why = [...(check ? [`init does not read \`${check}\``] : []), ...rests.flatMap((value) => value?.unsettled ?? []).slice(0, 1)];
    if (why.length === 0 && !mapping.guess) {
      const own = this.chain(instruction, mapping.slot);
      const link = own.guess ?? (own.fixed ? undefined : (this.chain(instruction, `${mapping.slot}.mint`).guess ?? this.chain(instruction, `${mapping.slot}.owner`).guess));
      if (link) why.push(`\`${link}\` is itself a guess to check`);
    }
    return why.length === 0 ? mapping : { ...mapping, guess: true, basis: `${mapping.basis}; ${why.join("; ")}` };
  }

  /** The seeds of the PDA in `slot`, whichever of the IDL and the source gives them. */
  private seeds(instruction: IdlInstructionFacts, slot: IdlAccountSlot): SlotSeeds | undefined {
    if (slot.seeds) return { parts: [...slot.seeds, ...(slot.seedsProgram ? [slot.seedsProgram] : [])].map((seed) => this.seedPart(seed)), at: IN_IDL };
    const field = this.field(instruction, slot.name);
    return field?.seedParts && { parts: field.seedParts, text: field.seeds, at: field.at };
  }

  private seedPart(seed: IdlSeed): SeedPart {
    if (seed.kind === "const") return seed.bytes === undefined ? { unsettled: "a constant" } : { bytes: seed.bytes };
    if (seed.kind !== "account") return { unsettled: (seed.kind === "arg" && seed.path) || "an expression" };
    const [holder, ...field] = seed.path.split(".");
    if (field.length === 0) return { key: seed.path };
    // A stored key names an account; a stored number, such as a counter, changes.
    const type = seed.type === undefined ? undefined : this.type(seed.type);
    const stored = type ? pubkeyFields(type).includes(field.join(".").toLowerCase()) : false;
    return stored ? { key: `${holder}.${field.join(".")}` } : { unsettled: seed.path };
  }

  private withUnlistedSeeds(instruction: IdlInstructionFacts, mapping: SlotMapping): SlotMapping {
    const pda = mapping.how === "account" ? this.pdas.get(mapping.slot) : undefined;
    if (!pda) return mapping;
    const here = this.field(instruction, mapping.slot)?.seeds;
    const where = here === undefined ? `at a PDA of \`${pda.seeds}\` where another instruction seeds it` : `at a PDA of \`${here}\``;
    return { ...mapping, basis: `${mapping.basis}; ${where}, which the IDL leaves out` };
  }

  /** What source that may be another program's declares is a guess about this one. */
  private fromThisProgram(mapping: SlotMapping): SlotMapping {
    return this.source.assumed === undefined || mapping.guess || mapping.at === IN_IDL
      ? mapping
      : { ...mapping, guess: true, basis: `${mapping.basis}; ${this.source.assumed}` };
  }

  /** A constraint that calls a method of the account itself: what it accepts is in that method. */
  private ownCheck(instruction: IdlInstructionFacts, slot: string): string | undefined {
    return lookup(this.source.unread, instruction.name)?.find(({ text }) => new RegExp(`(?<![\\w.])${slot}\\.(?!key\\(|to_account_info\\()\\w+\\(`).test(text))?.text;
  }

  private unknownStruct(instruction: IdlInstructionFacts): { reason: string; next: string } | undefined {
    const why = lookup(this.source.ambiguous, instruction.name);
    return why === undefined
      ? undefined
      : { reason: `its accounts struct is not certain: ${why}`, next: "rename or remove the one this program does not compile, then run `riptide init` again" };
  }

  /** Reads accounts the IDL does not list, so the mapped list may be short. */
  readsRemaining(instruction: IdlInstructionFacts): boolean {
    return [...this.source.readsRemaining].some((name) => sameName(name, instruction.name));
  }

  /** Some handler refuses a value of this name when it is zero. */
  refusesZero(name: string): boolean {
    return this.source.nonZero.has(name);
  }

  /** The stored field the source requires a value of this name to equal. */
  mustEqual(name: string): string | undefined {
    return this.source.mustEqual.get(name);
  }

  /** The program's source was found and its accounts struct for this instruction read. */
  sourceRead(instruction: IdlInstructionFacts): boolean {
    return this.fields(instruction) !== undefined;
  }

  // ---------- one slot ----------

  private slot(slot: IdlAccountSlot, instruction: IdlInstructionFacts): SlotMapping | SlotProblem {
    const by = (how: SlotMapping["how"], guess: boolean, basis: string): SlotMapping => ({ slot: slot.name, how, ...grounds(guess, basis, IN_IDL) });

    if (slot.address !== undefined) return by("address", false, "the IDL fixes its address");
    if (slot.signer && !(slot.optional && slot.name !== actorSlot(instruction))) return this.signer(slot, instruction);
    // The generated sim sends a program it knows by name, optional or not.
    if (slot.optional && wellKnownPubkey(slot.name) === undefined) return by("left_out", true, "the IDL makes it optional; the handler may still need it");
    if (this.facts.derivedAccounts.get(instruction.name)?.has(slot.name)) {
      // Says how the sim computes it from the accounts beside it, whichever those are.
      return by("derived", false, slot.seeds ? "PDA seeds in the IDL" : slot.relations.length > 0 ? `\`has_one\` on \`${slot.relations[0]}\`` : "the program's own id");
    }

    const field = this.field(instruction, slot.name);
    const program = this.program(slot, field);
    if (program) return program;
    const data = this.dataType(instruction, slot);
    if (data) return this.dataAccount(slot, instruction, data);
    if (field?.token) return field.token.kind === "mint" ? this.mint(slot, instruction, "a `Mint` in the source") : this.tokenAccount(slot, instruction, field);

    if (field) {
      const held = field.holds.kind === "data" ? `\`${field.holds.type}\`, which is no account type of this IDL` : undefined;
      if (held) return { slot: slot.name, reason: `holds ${held}` };
      const tied = this.tiesOf(instruction, slot.name).map(({ other }) => other).find((other) => other.includes("."));
      return {
        slot: slot.name,
        reason:
          field.holds.kind === "wallet"
            ? "is a wallet that does not sign: whose is not declared"
            : `is unchecked in the source, which does not say what it holds${tied ? ` (it must be \`${tied}\`)` : ""}`
      };
    }
    // Without source, a name is all a token slot has.
    if (/(^|_)mint$/.test(slot.name)) return this.mint(slot, instruction, "its name");
    const signer = instruction.accounts.find((other) => other.signer && slot.name.startsWith(`${other.name}_`));
    if (signer && /_(token_account|ata)$/.test(slot.name)) {
      return role(slot, { kind: "agent", holds: TOKEN_ACCOUNT, is: { open: { reason: UNNAMED_MINT, choices: [] } } }, { guess: true, basis: `its name: \`${signer.name}\`'s token account` });
    }
    return { slot: slot.name, reason: "has no seeds, relation, fixed address or type in the IDL that says what it is" };
  }

  private signer(slot: IdlAccountSlot, instruction: IdlInstructionFacts): SlotMapping | SlotProblem {
    // signer-seats.ts: the generated sim signs as the actor alone, and leaves such a seat to setup.
    if (slot.name !== actorSlot(instruction) && slot.relations.length > 0) {
      return { slot: slot.name, reason: `is a second signer that must be the key \`${slot.relations[0]}\` stores, which the generated sim does not sign for`, unfillable: true };
    }
    // Owning a token account is what anyone can do, so it shows no right to sign.
    const own = this.tiesOf(instruction, slot.name).find(
      ({ other }) => other.includes(".") && !this.field(instruction, base(other))?.token
    );
    if (own) return { slot: slot.name, how: "actor", guess: false, basis: `it must be \`${own.other}\`, the actor's own record`, at: own.at };
    if (instruction.accounts.some((other) => seedsNaming(other, slot.name))) {
      return { slot: slot.name, how: "actor", guess: false, basis: "a PDA of this instruction is seeded by it", at: IN_IDL };
    }
    return {
      slot: slot.name,
      how: "actor",
      guess: true,
      basis: "no constraint says who signs; a check inside the handler would not show"
    };
  }

  private program(slot: IdlAccountSlot, field: AnchorAccountField | undefined): SlotMapping | undefined {
    const wellKnown = wellKnownPubkey(slot.name);
    const declared = field?.holds.kind === "program" ? field.holds : undefined;
    const address = wellKnown ?? (declared && PROGRAM_ADDRESSES[declared.type]);
    if (address === undefined) return undefined;
    if (field && !declared && field.holds.kind !== "unchecked") return undefined;
    const guess = !declared || declared.oneOf;
    const basis = !declared
      ? "its name"
      : declared.oneOf
        ? `the source takes any \`${declared.type}\`; SPL Token is assumed, not Token-2022`
        : `\`Program<${declared.type}>\` in the source`;
    // A well-known name needs no `[accounts]` entry; another one carries the address.
    return wellKnown
      ? { slot: slot.name, how: "program", ...grounds(guess, basis, field?.at) }
      : role(slot, { kind: "shared", holds: { address }, is: {} }, grounds(guess, basis, field?.at));
  }

  /** A mint any caller may choose is still a guess: only its handler shows whether it takes another. */
  private mint(slot: IdlAccountSlot, instruction: IdlInstructionFacts, basis: string): SlotMapping | SlotProblem {
    const per = this.chain(instruction, slot.name).actors;
    if (per) return { slot: slot.name, reason: `is a mint ${per.reason}`, holds: { decoder: "spl_mint" } };
    const address = this.identities.of(instruction, slot.name);
    const why: Grounds =
      address.keys.length > 0
        ? grounds(false, `${basis}, and it must be ${address.shown}`, address.at)
        : { guess: true, basis: `${basis}, which no constraint fixes: init uses one for every instruction that takes \`${slot.name}\`` };
    return this.settled(instruction, role(slot, { kind: "shared", holds: { decoder: "spl_mint" }, is: identity({ address }) }, why), address);
  }

  private tokenAccount(slot: IdlAccountSlot, instruction: IdlInstructionFacts, field: AnchorAccountField): SlotMapping | SlotProblem {
    const address = this.identities.of(instruction, slot.name);
    const mint = this.identities.of(instruction, `${slot.name}.mint`);
    const authority = this.identities.of(instruction, `${slot.name}.owner`);
    if (authority.open) return { slot: slot.name, reason: `is a token account whose authority ${authority.open.reason}`, holds: TOKEN_ACCOUNT };

    const token = (whose: Whose, basis: string, at?: string): SlotMapping | SlotProblem => {
      const per = this.chain(instruction, slot.name).actors ?? this.chain(instruction, `${slot.name}.mint`).actors;
      if (whose.kind === "shared" && per) return { slot: slot.name, reason: `is a token account the program's authority holds, ${per.reason}`, holds: TOKEN_ACCOUNT };
      if (whose.kind === "agent" && address.keys.length > 0 && !address.unsettled && !address.keys.some((key) => /(?:^| )actor(?:\.| |$)/.test(key))) {
        return { slot: slot.name, reason: `is a token account of the actor at one address, ${address.shown}: it is not one per actor`, holds: TOKEN_ACCOUNT };
      }
      const named = mint.keys.length > 0 ? ` and ${mint.shown} its mint` : "";
      // An address says which account it is by itself; else it takes a mint, whoever owns it.
      const nameless = address.keys.length === 0 && mint.keys.length === 0 && !mint.open;
      const is = identity({ address, mint, authority });
      const mapping = role(
        slot,
        { kind: whose.kind, holds: TOKEN_ACCOUNT, is: nameless && !is.open ? { ...is, open: { reason: UNNAMED_MINT, choices: [] } } : is },
        grounds(whose.guess, `${basis}${named}`, joined(at, address.at, mint.at))
      );
      if (address.keys.length > 0 && address.unsettled === undefined) return this.settled(instruction, mapping);
      const settled = this.settled(instruction, mapping, address, mint, authority);
      // The program can hold several of one mint: fees apart from deposits, say.
      const several = whose.kind === "shared" && !settled.guess && field.token?.kind === "token_account" && !field.token.associated;
      return several ? { ...settled, guess: true, basis: `${settled.basis}; any other token account of that mint and authority would pass` } : settled;
    };

    const owner = this.tiesOf(instruction, `${slot.name}.owner`)[0];
    const stored = this.tiesOf(instruction, slot.name).find(({ other }) => other.includes(".") && base(other) !== slot.name);
    const holder = owner ?? stored;
    if (holder !== undefined) {
      const whose = this.whose(base(holder.other), instruction);
      if (!whose) return { slot: slot.name, reason: `is a token account of \`${holder.other}\`, and whose that is is not declared`, holds: TOKEN_ACCOUNT };
      return token(whose, owner ? `the source makes \`${owner.other}\` its authority` : `it must be \`${holder.other}\``, holder.at);
    }
    if (authority.keys.length > 0) return token({ kind: "shared", guess: false }, `the source makes ${authority.shown} its authority`, authority.at);
    if (address.keys.length > 0) return token({ kind: "shared", guess: false }, `it must be ${address.shown}`, address.at);
    const between = this.betweenHolders(instruction, address);
    if (between) return token(between, `it is one of ${address.open!.choices.map(shownKey).join(" or ")}`);
    if (field.token?.kind === "token_account" && field.token.authority) {
      return {
        slot: slot.name,
        reason: `is a token account whose authority the source computes (\`${field.token.authority.replace(/\s+/g, " ")}\`)`,
        holds: TOKEN_ACCOUNT
      };
    }
    const actor = actorSlot(instruction);
    if (actor && slot.name.startsWith(`${actor}_`)) return token({ kind: "agent", guess: true }, `a \`TokenAccount\` in the source, \`${actor}\`'s by its name`);
    if (SHARED_TOKEN_NAME.test(slot.name)) return token({ kind: "shared", guess: true }, "a `TokenAccount` in the source, the program's by its name");
    return { slot: slot.name, reason: "is a token account with no declared authority: whose is not known", holds: TOKEN_ACCOUNT };
  }

  /** Whose an account that may be one of several stored keys is, when all of them are held the same way. */
  private betweenHolders(instruction: IdlInstructionFacts, address: KeyValue): Whose | undefined {
    const kinds = new Set((address.open?.choices ?? []).map((choice) => this.whose(base(choice), instruction)?.kind));
    const [kind] = kinds;
    return kinds.size === 1 && kind ? { kind, guess: true } : undefined;
  }

  // ---------- program data accounts ----------

  private dataAccount(
    slot: IdlAccountSlot,
    instruction: IdlInstructionFacts,
    data: { type: IdlAccountFacts } & Grounds
  ): SlotMapping | SlotProblem {
    if (slot.foreignPda) return { slot: slot.name, reason: `holds a \`${data.type.name}\` that another program owns` };
    const whose = this.whoseData(slot, instruction, data.type);
    if ("reason" in whose) return { slot: slot.name, reason: whose.reason, holds: { idlType: data.type.name } };
    const found = this.identities.of(instruction, slot.name);
    // The actor's own is any of theirs; of what all share, there may be several.
    const free = whose.kind === "shared" && found.keys.length === 0 && found.unsettled === undefined;
    const address = free ? { ...found, unsettled: unfixed(slot.name) } : found;
    const must = address.keys.length > 0 ? `; it must be ${address.shown}` : "";
    const mapping = role(
      slot,
      { kind: whose.kind, holds: { idlType: data.type.name }, is: identity({ address }) },
      grounds(data.guess || whose.guess, `${data.basis}; ${whose.basis}${must}`, joined(data.at, whose.at, address.at))
    );
    return this.settled(instruction, mapping, address);
  }

  /** The actor's own account, the program's shared one, or neither shown. */
  private whoseData(
    slot: IdlAccountSlot,
    instruction: IdlInstructionFacts,
    type: IdlAccountFacts
  ): { kind: AccountRole["kind"]; guess: boolean; basis: string; at?: string } | { reason: string } {
    const usage = this.usage.get(type.name)!;
    if (usage.singleton) {
      return usage.only
        ? { kind: "shared", guess: false, basis: "its seeds are constants, so there is one", at: IN_IDL }
        : { kind: "shared", guess: false, basis: "its seeds are constants", at: IN_IDL };
    }

    const actor = actorSlot(instruction);
    const tie = instruction.accounts
      .filter((other) => other.signer)
      .flatMap((signer) => this.storedKeyTies(instruction, slot.name, signer.name))
      // An account its admin signs for is the program's, not one per signer.
      .find(({ field }) => !PRIVILEGED_NAME.test(lastName(field)));
    if (tie) return { kind: "agent", guess: this.ownsByField(type, tie.field)?.guess ?? true, basis: `\`${slot.name}.${tie.field}\` must be the signer`, at: tie.at };

    const keys = storedKeyNames(type.fields, this.facts);
    const owner = keys.find((field) => OWNER_FIELDS.has(field));
    const through = this.tieThroughActorsAccount(instruction, slot.name);
    if (through) {
      const owns = OWNER_FIELDS.has(lastName(through.key));
      return owns || owner
        ? { kind: "agent", guess: !owns || through.guess, basis: `\`${through.key}\` must be \`${through.account}\`, the actor's own`, at: through.at }
        : { reason: `is a \`${type.name}\` whose \`${through.key}\` must be \`${through.account}\`, the actor's own: whether each actor has one is not declared` };
    }

    const named = actor && keys.includes(actor) && (owner === actor || (actor === "authority" && !usage.usedUntied));
    if (named) return { kind: "agent", guess: true, basis: `it stores \`${actor}\`, which is also the signer's name` };
    if (owner) {
      const signers = instruction.accounts.filter((other) => other.signer);
      const readable = this.fields(instruction) !== undefined;
      if (!readable && signers.length === 1 && !SERVICE_NAME.test(actor!)) {
        return { kind: "agent", guess: true, basis: `it stores an \`${owner}\` and one account signs` };
      }
      const delegate = actor === "authority" && usage.perUser ? this.storedDelegate(instruction) : undefined;
      if (delegate) {
        return { kind: "agent", guess: true, basis: `it stores an \`${owner}\`, and \`authority\` is the owner or the key in \`${delegate}\`` };
      }
      return { reason: `is a \`${type.name}\` that stores its \`${owner}\`, and nothing ties it to a signer: whose is not declared` };
    }
    const seeded = usage.seeded && !usage.perUser && !usage.opaque;
    const own = seeded ? undefined : this.chain(instruction, slot.name).actors;
    if (own?.seeded) return { reason: `is a \`${type.name}\` ${own.reason}` };
    // One market for everyone is the normal case, and the program refuses any other than the one its holder names.
    if (own) return { kind: "shared", guess: true, basis: "whether each actor has one is not declared: init uses one for every actor" };
    return {
      kind: "shared",
      guess: !seeded,
      basis: seeded ? "no signer or owner is in its seeds" : `\`${type.name}\` stores no owner init recognizes`,
      ...(seeded ? { at: IN_IDL } : {})
    };
  }

  /** The key `slot` stores that must be an account of the actor's own, such as a profile PDA seeded by the signer. */
  private tieThroughActorsAccount(
    instruction: IdlInstructionFacts,
    slot: string
  ): { key: string; account: string; guess: boolean; at: string } | undefined {
    for (const account of instruction.accounts) {
      if (account.signer || account.name === slot) continue;
      const key = this.tiesOf(instruction, account.name).find(({ other }) => other.startsWith(`${slot}.`));
      const whose = key === undefined ? undefined : this.whose(account.name, instruction);
      if (whose?.kind === "agent") return { key: key!.other, account: account.name, guess: whose.guess, at: key!.at };
    }
    return undefined;
  }

  /** Where an account of this instruction that has an owner also stores a key that acts for them. */
  private storedDelegate(instruction: IdlInstructionFacts): string | undefined {
    for (const slot of instruction.accounts) {
      const type = this.dataType(instruction, slot)?.type;
      const keys = type ? pubkeyFields(type) : [];
      const delegate = keys.find((field) => /(^|_)(session|delegate|delegated)(_|$)/.test(field));
      if (delegate && keys.some((field) => field !== delegate && OWNER_FIELDS.has(field))) return `${slot.name}.${delegate}`;
    }
    return undefined;
  }

  /**
   * What the account at `path` rests on: the accounts whose stored key it must
   * equal, or that seed it, each with all that one rests on in turn. It is
   * declared only if every link is. `guess` names a link that is not. `actors`
   * says why each actor may have one, which a guessed link does not rule out.
   * `fixed` when an account all actors share, declared all the way, or a
   * constant says which it is: then nothing else matters.
   */
  private chain(
    instruction: IdlInstructionFacts,
    path: string
  ): { fixed?: true; guess?: string; actors?: { seeded: boolean; reason: string } } {
    const reached = this.identities.reach(instruction, path);
    if (lookup(this.source.fixed, instruction.name)?.some((fixed) => fixed.address !== undefined && reached.has(fixed.path))) return { fixed: true };
    let guess: string | undefined;
    let stored: string | undefined;
    let seeded: string | undefined;
    for (const node of reached.keys()) {
      const holder = base(node);
      const slot = instruction.accounts.find(({ name }) => name === holder);
      if (!slot || slot.signer || (node !== holder && (holder === base(path) || this.field(instruction, holder)?.token))) continue;
      if (node !== holder) {
        // Two accounts that name each other say nothing more about either.
        if (this.leadsBack(holder)) continue;
        const link = this.link(instruction, holder);
        if (link?.kind === "shared" && !link.guess) return { fixed: true };
        if (!link || link.guess) guess ??= holder;
        if (link?.kind === "agent") stored ??= `at \`${node}\`, and \`${holder}\` is the actor's own: whether each actor has one is not declared`;
        else if (!link) stored ??= `at \`${node}\`, and nothing declares whose \`${holder}\` is`;
        continue;
      }
      if (slot.address !== undefined) return { fixed: true };
      for (const part of this.seeds(instruction, slot)?.parts ?? []) {
        const name = "key" in part ? base(part.key) : holder;
        const seat = instruction.accounts.find((other) => other.name === name);
        if (name === holder || this.leadsBack(name) || (seat && this.program(seat, this.field(instruction, name)))) continue;
        const link = this.link(instruction, name);
        if (link?.kind === "agent") seeded ??= `seeded by \`${name}\`, the actor's own: whether each actor has one is not declared`;
        if (!link || link.guess) guess ??= name;
      }
    }
    const reason = seeded ?? stored;
    return { ...(guess === undefined ? {} : { guess }), ...(reason === undefined ? {} : { actors: { seeded: seeded !== undefined, reason } }) };
  }

  /** Whose the account in `slot` is, a guess unless which one it is is settled too. */
  private link(instruction: IdlInstructionFacts, name: string): Whose | undefined {
    const whose = this.whose(name, instruction);
    if (!whose || whose.guess || instruction.accounts.some((slot) => slot.name === name && slot.signer)) return whose;
    const which = this.identities.of(instruction, name);
    return { kind: whose.kind, guess: which.unsettled !== undefined || (whose.kind === "shared" && which.keys.length === 0) };
  }

  /** Whose the account in `slot` is, following it to the signer or to shared state: a guess if anything on the way is. */
  private whose(name: string, instruction: IdlInstructionFacts): Whose | undefined {
    if (this.leadsBack(name)) return undefined;
    const anywhere = `${instruction.name} ${name}`;
    const here = [anywhere, ...[...this.following].sort()].join(" ");
    const known = this.known.get(anywhere) ?? this.known.get(here) ?? this.follow(name, instruction);
    this.known.set(known.ledBack.size === 0 ? anywhere : here, known);
    known.ledBack.forEach((account) => this.ledBack.add(account));
    return known.whose;
  }

  private follow(name: string, instruction: IdlInstructionFacts): { whose: Whose | undefined; ledBack: ReadonlySet<string> } {
    this.spend();
    const outer = this.ledBack;
    const ledBack = new Set<string>();
    this.ledBack = ledBack;
    this.following.add(name);
    let whose = this.holder(name, instruction);
    if (whose && !whose.guess && !instruction.accounts.some((slot) => slot.name === name && slot.signer)) {
      whose = { kind: whose.kind, guess: this.chain(instruction, name).guess !== undefined };
    }
    this.following.delete(name);
    this.ledBack = outer;
    ledBack.delete(name);
    return { whose, ledBack };
  }

  private leadsBack(name: string): boolean {
    if (!this.following.has(name)) return false;
    this.ledBack.add(name);
    return true;
  }

  private holder(name: string, instruction: IdlInstructionFacts): Whose | undefined {
    const slot = instruction.accounts.find((candidate) => candidate.name === name);
    if (!slot) return undefined;
    if (slot.signer) return { kind: "agent", guess: slot.name !== actorSlot(instruction) };
    const data = this.dataType(instruction, slot);
    const selfSeeded = slot.seeds?.some((seed) => seed.kind === "account" && base(seed.path) === slot.name) ?? false;
    if (slot.seeds && !selfSeeded) {
      const parts = slot.seeds.flatMap((seed) => (seed.kind === "account" ? [this.whose(base(seed.path), instruction)] : []));
      if (parts.some((part) => part === undefined)) return undefined;
      return {
        kind: parts.some((part) => part!.kind === "agent") ? "agent" : "shared",
        guess: parts.some((part) => part!.guess)
      };
    }
    if (!data) return slot.address !== undefined || this.field(instruction, name)?.token?.kind === "mint" ? { kind: "shared", guess: false } : undefined;
    const whose = this.whoseData(slot, instruction, data.type);
    return "reason" in whose ? undefined : { kind: whose.kind, guess: data.guess || whose.guess };
  }

  private dataType(
    instruction: IdlInstructionFacts,
    slot: IdlAccountSlot
  ): ({ type: IdlAccountFacts } & Grounds) | undefined {
    const field = this.field(instruction, slot.name);
    if (field && field.holds.kind !== "unchecked") {
      const type = field.holds.kind === "data" ? this.type(field.holds.type) : undefined;
      return type && { type, guess: false, basis: `\`Account<${type.name}>\` in the source`, at: field.at };
    }
    for (const other of instruction.accounts) {
      for (const seed of other.seeds ?? []) {
        if (seed.kind !== "account" || seed.type === undefined || !seed.path.startsWith(`${slot.name}.`)) continue;
        const type = this.type(seed.type);
        if (type) return { type, guess: false, basis: `a PDA seed in the IDL reads \`${seed.path}\` of a \`${type.name}\``, at: IN_IDL };
      }
    }
    if (field) return undefined;
    const type = this.type(slot.name);
    return type && { type, guess: true, basis: `named like the IDL type \`${type.name}\`` };
  }

  /** What the source requires of this signer in a constraint init cannot follow. */
  private unreadRule(instruction: IdlInstructionFacts, signer: string): string | undefined {
    return (
      lookup(this.source.unread, instruction.name)?.find((constraint) => constraint.names.has(signer))?.text ??
      lookup(this.source.fixed, instruction.name)?.find((key) => key.path === signer)?.constant
    );
  }

  private typeUsage(type: IdlAccountFacts): TypeUsage {
    const usage = { seeded: false, singleton: true, perUser: false, opaque: false, usedUntied: false };
    const hasSource = this.source.instructions.size > 0;
    const places = new Map<string, SlotSeeds>();
    let elsewhere = false;
    for (const instruction of this.facts.instructions) {
      for (const slot of instruction.accounts) {
        if (this.dataType(instruction, slot)?.type !== type) continue;
        const seeds = this.seeds(instruction, slot);
        if (seeds?.parts.every((part) => "bytes" in part)) places.set(JSON.stringify(seeds.parts), seeds);
        else if (seeds !== undefined || slot.signer || this.field(instruction, slot.name)?.creates || this.field(instruction, slot.name)?.zeroed) elsewhere = true;
        const signers = instruction.accounts.filter((other) => other.signer && other.name !== slot.name);
        const bySigner = signers.some((signer) => seedsNaming(slot, signer.name));
        if (slot.seeds) {
          usage.seeded = true;
          if (!slot.seeds.every((seed) => seed.kind === "const")) usage.singleton = false;
          // A seed that is an arg, or that the IDL cannot express, could be a user's key.
          if (slot.seeds.some((seed) => seed.kind === "arg" || seed.kind === "unknown")) usage.opaque = true;
          const byOwner = slot.seeds.some(
            (seed) => seed.kind === "account" && base(seed.path) === slot.name && OWNER_FIELDS.has(seed.path.split(".")[1] ?? "")
          );
          if (bySigner || byOwner) usage.perUser = true;
        }
        const tied = signers.some(
          (signer) => storedKeyNames(type.fields, this.facts).includes(signer.name) || this.storedKeyTies(instruction, slot.name, signer.name).length > 0
        );
        // An instruction whose struct was not read may tie it out of sight.
        const hidden = slot.optional || (hasSource && !this.fields(instruction));
        // A keeper or admin touching one user's account says nothing about whose it is.
        const outsider = signers.some((signer) => SERVICE_NAME.test(signer.name) || PRIVILEGED_NAME.test(signer.name));
        if (signers.length > 0 && !hidden && !outsider && !bySigner && !tied) {
          usage.usedUntied = true;
        }
      }
    }
    const [only, another] = places.values();
    return { ...usage, singleton: usage.seeded && usage.singleton, ...(only && !another && !elsewhere ? { only } : {}) };
  }

  /** How well a tie through `field` shows the account is the signer's own; undefined when it shows a trusted key. */
  private ownsByField(type: IdlAccountFacts, field: string): { guess: boolean } | undefined {
    const usage = this.usage.get(type.name)!;
    if (usage.singleton || (!usage.perUser && usage.usedUntied)) return undefined;
    if (OWNER_FIELDS.has(lastName(field))) return { guess: !usage.perUser };
    return field === "authority" && !usage.usedUntied ? { guess: true } : undefined;
  }

  // ---------- instructions no persona may send ----------

  private privilegedSigner(instruction: IdlInstructionFacts): { reason: string; next: string } | undefined {
    const tied = this.trustedKey(instruction);
    if (tied) {
      return {
        reason: `signer \`${tied.signer}\` must be the key \`${tied.key}\` stores, which is not every actor's`,
        next: `${SETUP_NEXT}, signed with that key`
      };
    }
    for (const signer of instruction.accounts.filter((slot) => slot.signer && !slot.optional)) {
      const own = instruction.accounts.some(
        (holder) =>
          holder !== signer &&
          (seedsNaming(holder, signer.name) ||
            (!this.field(instruction, holder.name)?.token && this.storedKeyTies(instruction, holder.name, signer.name).length > 0))
      );
      const rule = this.unreadRule(instruction, signer.name);
      if (rule) {
        return {
          reason: `signer \`${signer.name}\` is limited by a constraint init cannot follow (\`${rule}\`)`,
          next: `${SETUP_NEXT}, or map it if every actor meets that constraint`
        };
      }
      // The same seat elsewhere: its handler may make the check its struct does not.
      const elsewhere = own || !(PRIVILEGED_NAME.test(signer.name) || /(^|_)authority(_|$)/.test(signer.name))
        ? undefined
        : this.facts.instructions
            .map((other) => ({ other, trusted: this.trustedKey(other) }))
            .find(({ trusted }) => trusted?.signer === signer.name);
      if (elsewhere) {
        return {
          reason: `signer \`${signer.name}\` must be the key \`${elsewhere.trusted!.key}\` stores in \`${elsewhere.other.name}\`, so likely here too`,
          next: `${SETUP_NEXT}, or map it if any signer may send it`
        };
      }
      if (!own && PRIVILEGED_NAME.test(signer.name)) {
        return {
          reason: `signer \`${signer.name}\` is named like a key the program trusts, and nothing in the IDL${this.fields(instruction) ? " or the accounts struct" : ""} says who may sign`,
          next: `${SETUP_NEXT}, or map it if any signer may send it`
        };
      }
    }
    return undefined;
  }

  /** A signer that must be a key shared state stores, and where it is stored. */
  private trustedKey(instruction: IdlInstructionFacts): { signer: string; key: string } | undefined {
    for (const signer of instruction.accounts.filter((slot) => slot.signer && !slot.optional)) {
      for (const holder of instruction.accounts) {
        // Anyone can own a token account: it neither restricts the signer nor vouches for it.
        if (holder === signer || this.field(instruction, holder.name)?.token) continue;
        const type = this.dataType(instruction, holder)?.type;
        const tie = this.storedKeyTies(instruction, holder.name, signer.name).find(
          ({ field }) => !(type && (seedsNaming(holder, signer.name) || this.ownsByField(type, field)))
        );
        if (tie) return { signer: signer.name, key: `${holder.name}.${tie.field}` };
      }
    }
    return undefined;
  }

  /** A data account created at a fresh keypair signs once, for its own creation, beside the signer that pays. */
  private signsAsNewAccount(instruction: IdlInstructionFacts): { reason: string; next: string } | undefined {
    const created = instruction.accounts.filter((slot) => signsForItself(slot, instruction) && this.holdsData(instruction, slot));
    return created.length === 0
      ? undefined
      : {
          reason: `creates ${created.map((slot) => `\`${slot.name}\``).join(", ")}, which signs with its own new key`,
          next: "call it in tick-0 setup, signed by that keypair, not as a persona action"
        };
  }

  private holdsData(instruction: IdlInstructionFacts, slot: IdlAccountSlot): boolean {
    return this.dataType(instruction, slot) !== undefined || this.field(instruction, slot.name)?.token !== undefined;
  }

  /**
   * `init` fails on an account that exists: at an address no signer or arg
   * varies it works once per run, and at one the generated sim cannot derive it
   * never works, since the sim would lay the account down at tick 0.
   */
  private createsOnce(instruction: IdlInstructionFacts): { reason: string; next: string } | undefined {
    for (const slot of instruction.accounts) {
      if (!this.field(instruction, slot.name)?.createsOnce || slot.signer) continue;
      if (!this.facts.derivedAccounts.get(instruction.name)?.has(slot.name)) {
        return {
          reason: `creates \`${slot.name}\`, at an address the IDL does not give`,
          next: "send it from a hand-authored flow that derives the address"
        };
      }
      const fixed = slot.seeds?.every(
        (seed) =>
          seed.kind === "const" ||
          (seed.kind === "account" && !seed.path.includes(".") && this.whose(seed.path, instruction)?.kind === "shared")
      );
      if (fixed) {
        return {
          reason: `creates \`${slot.name}\`, at an address every sender shares: a second call fails`,
          next: "call it once in tick-0 setup, not as a persona action"
        };
      }
    }
    return undefined;
  }

  // ---------- lookups ----------

  /** The keys `holder` stores that must equal the account `slot`, by field path. */
  private storedKeyTies(instruction: IdlInstructionFacts, holder: string, slot: string): Array<{ field: string; at: string }> {
    return this.tiesOf(instruction, slot).flatMap(({ other, at }) => {
      const [account, ...field] = other.split(".");
      return account === holder && field.length > 0 ? [{ field: field.join("."), at }] : [];
    });
  }

  private tiesOf(instruction: IdlInstructionFacts, path: string): Array<{ other: string; at: string }> {
    return this.identities.tiesOf(instruction, path);
  }

  private fields(instruction: IdlInstructionFacts): readonly AnchorAccountField[] | undefined {
    return lookup(this.source.instructions, instruction.name);
  }

  private field(instruction: IdlInstructionFacts, slot: string): AnchorAccountField | undefined {
    return this.fields(instruction)?.find((field) => sameName(field.name, slot));
  }

  private type(name: string): IdlAccountFacts | undefined {
    const alike = this.facts.accounts.filter((account) => sameName(account.name, name));
    return alike.length === 1 ? alike[0] : alike.find((account) => account.name === name);
  }
}

/** A wallet signs alone or read-only; a new account signs written, beside its payer. */
export function signsForItself(slot: IdlAccountSlot, instruction: IdlInstructionFacts): boolean {
  return slot.signer && slot.writable && instruction.accounts.some((other) => other.signer && other.name !== slot.name);
}

function seedsNaming(slot: IdlAccountSlot, signer: string): boolean {
  return slot.seeds?.some((seed) => seed.kind === "account" && seed.path === signer) ?? false;
}

function pubkeyFields(type: IdlAccountFacts): string[] {
  return type.fields.filter((field) => observationTypeFor(field.type) === "pubkey").map((field) => field.name.toLowerCase());
}

function role(slot: IdlAccountSlot, value: AccountRole, why: Grounds): SlotMapping {
  return { slot: slot.name, how: "account", ...why, role: value };
}

/** The places that together declare it. */
function joined(...places: Array<string | undefined>): string | undefined {
  const named = [...new Set(places.flatMap((place) => place?.split(", ") ?? []))];
  return named.length === 0 ? undefined : named.join(", ");
}

/** `usdc_mint` for `config.usdc_mint`: the key an account stores under the name another passes it by. */
function lastName(path: string): string {
  return path.split(".").at(-1)!;
}
