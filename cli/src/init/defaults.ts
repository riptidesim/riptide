// Build the adapter init can write from the IDL and the program's source.
//
// The rule this module enforces: write down what the IDL and the source
// declare, mark what was read into a name as a guess (account-evidence.ts),
// and record everything else under `[lineage]` with its next step. A "not
// derivable" always beats a guess that could be wrong: the agent tier (the
// `/riptide-assess` Skill) is the escape hatch for the rest.
//
// Deliberately program-agnostic: no protocol-family detection, no
// invented invariants, no semantics class. Those belong to the agent
// tier, not the deterministic one.

import {
  DEFAULT_DISCRIMINATOR_BYTES,
  fixedFieldsSize,
  isRuntimeAmountType,
  normalizeIdlName,
  observationTypeFor,
  type IdlAccountFacts,
  type IdlFacts,
  type IdlInstructionFacts
} from "./idl-facts.js";
import { AccountEvidence, signsForItself, type AccountRole, type Evidence, type Grounds, type InstructionAccounts, type SlotMapping } from "./account-evidence.js";
import { knownApart, mayBe, sameAccount, type AccountIdentity, type KeyValue } from "./account-identity.js";
import { ADAPTER_LINEAGE_TEXT_MAX_LEN } from "../schemas/adapter.js";
import type { ArgLeaf } from "../sim/arg-leaves.js";
import { argWords, isSlippageLimit, NOT_AMOUNT_WORDS } from "../sim/slippage-limits.js";
import { NO_ANCHOR_FACTS, type AnchorProgramFacts, type UnlistedPda } from "../sim/anchor-source.js";
import { DEFAULT_ACTOR_PERSONA } from "./personas-catalog.js";

export type DefaultedAccount = Grounds & {
  /** Adapter key: the slot name, or another when a different account has that name. */
  name: string;
  /** The instruction account slot it fills. */
  slot: string;
  kind: "agent" | "shared";
  space: number;
  holds: AccountRole["holds"];
  is: AccountIdentity;
  /** The instructions whose slot it fills. */
  usedBy: string[];
  /** Fields a mapped instruction can change; empty when only an unmapped one touches the account. */
  observations: Array<{ field: string; type: "int" | "uint" | "bool" | "pubkey" }>;
};

export interface DefaultedInstruction {
  name: string;
  action: string;
  label: string;
  /** The value bound to the runtime's per-decision amount, when there is one: an arg, or a field's path. */
  amount?: string;
  /** Slippage floors, sent as 0: the persona accepts any result. */
  floors: string[];
  /** `guessed` when any slot, the amount or a floor is. */
  evidence: Evidence;
  /** False when only the IDL was read: it does not list every signer rule or account a handler needs. */
  sourceRead: boolean;
  accounts: SlotMapping[];
}

export interface DefaultedPersona {
  slug: string;
  label: string;
  actionRateMultiplier: number;
  actionWeights: Record<string, number>;
}

/** An IDL instruction init did not map. */
export interface UnmappedInstruction {
  instruction: string;
  /** Every account is known: only its args or a decision are missing. */
  accountsResolved: boolean;
  reason: string;
  /** What would map it, or what to call it as instead. */
  next: string;
}

export interface DefaultAdapterPlan {
  accounts: DefaultedAccount[];
  instructions: DefaultedInstruction[];
  unmapped: UnmappedInstruction[];
  personas: DefaultedPersona[];
  inferredAssumptions: string[];
  unsupportedFields: string[];
}

interface Candidate {
  instruction: IdlInstructionFacts;
  accounts: InstructionAccounts;
}

const DECODER_SPACE = { spl_token_account: 165, spl_mint: 82 } as const;
/** What a run watches of an SPL account: the balance, or the supply. */
const DECODER_OBSERVES = { spl_token_account: "amount", spl_mint: "supply" } as const;

/**
 * The adapter init can write from the IDL and the program's source, and why it
 * left out what it did. With no account and no instruction the caller keeps the
 * thin scaffold.
 */
export function planDefaultAdapter(facts: IdlFacts, source: AnchorProgramFacts = NO_ANCHOR_FACTS): DefaultAdapterPlan {
  const evidence = new AccountEvidence(facts, source);
  const unsupportedFields: string[] = [];
  const candidates = facts.instructions.map((instruction): Candidate => ({ instruction, accounts: evidence.instruction(instruction) }));
  const roles = chooseRoles(candidates, facts, unsupportedFields);
  const fillsOf = ({ instruction, accounts }: Candidate) => accounts.mappings.map((mapping) => roles.fill(mapping, instruction.name));
  const resolved = candidates.flatMap((candidate) => {
    const { withheld, problems } = candidate.accounts;
    const fills = fillsOf(candidate);
    return withheld || problems.length > 0 || fills.some((fill) => "reason" in fill) ? [] : [fills as SlotMapping[]];
  });
  // An account no usable instruction takes would widen the observed surface
  // without anything ever writing to it. With none usable, every sized account
  // stays: whoever maps the first instruction needs it.
  const touched = new Set(resolved.flatMap((mappings) => mappings.map((mapping) => mapping.entry)));
  const declared = roles.accounts.filter((account) => resolved.length === 0 || touched.has(account.name));

  const instructions: DefaultedInstruction[] = [];
  const unmapped: UnmappedInstruction[] = [];
  for (const candidate of candidates) {
    const { instruction, accounts } = candidate;
    if (accounts.withheld) {
      unmapped.push({ instruction: instruction.name, accountsResolved: false, ...accounts.withheld });
      continue;
    }
    const fills = fillsOf(candidate);
    const unfilled = fills.flatMap((fill) => ("reason" in fill ? [fill] : []));
    const problems = [...accounts.problems, ...unfilled];
    const mappings = fills.flatMap((fill) => ("reason" in fill ? [] : [fill]));
    if (problems.length > 0) {
      unmapped.push({
        instruction: instruction.name,
        accountsResolved: false,
        reason: `account slot(s) ${problems.map(({ slot }) => `\`${slot}\``).join(", ")} could not be resolved (${problems
          .map(({ slot, reason }) => `\`${slot}\` ${reason}`)
          .join("; ")})`,
        next: whatToDeclare(candidate, mappings, unfilled, declared, facts, evidence)
      });
      continue;
    }
    const args = planArgs(instruction, mappings, undecidedAccounts(instruction, mappings, declared, evidence), evidence);
    const sourceRead = evidence.sourceRead(instruction);
    if ("reason" in args) {
      unmapped.push({ instruction: instruction.name, accountsResolved: true, ...args });
      continue;
    }
    instructions.push({
      name: instruction.name,
      action: instruction.name,
      label: titleize(instruction.name),
      amount: args.amount,
      floors: args.floors,
      sourceRead,
      evidence: !sourceRead || args.amount !== undefined || args.floors.length > 0 || mappings.some((mapping) => mapping.evidence === "guessed") ? "guessed" : "proven",
      accounts: mappings
    });
  }

  const observed = new Set(instructions.flatMap((instruction) => instruction.accounts.map((mapping) => mapping.entry)));
  const accounts = declared.map((account) =>
    instructions.length === 0 || observed.has(account.name) ? account : { ...account, observations: [] }
  );
  unsupportedFields.push(...unmapped.map(unmappedLine));
  for (const account of accounts) {
    if (account.observations.length === 0 && "idlType" in account.holds) {
      unsupportedFields.push(`account \`${account.name}\` — declared for the unmapped instructions that take it, so its fields are not observed`);
    }
  }

  return {
    accounts,
    instructions,
    unmapped,
    personas:
      instructions.length === 0
        ? []
        : [
            {
              slug: DEFAULT_ACTOR_PERSONA.slug,
              label: DEFAULT_ACTOR_PERSONA.label,
              actionRateMultiplier: DEFAULT_ACTOR_PERSONA.actionRateMultiplier,
              actionWeights: Object.fromEntries(instructions.map((instruction) => [instruction.action, 1]))
            }
          ],
    inferredAssumptions: assumptions(accounts, instructions, evidence.pdas),
    unsupportedFields
  };
}

/** The `[accounts]` entries and the `[instructions]` line that map an instruction once somebody says whose its open accounts are. */
function whatToDeclare(
  { instruction, accounts }: Candidate,
  mappings: SlotMapping[],
  unfilled: Unfilled[],
  declared: DefaultedAccount[],
  facts: IdlFacts,
  evidence: AccountEvidence
): string {
  const unfillable = accounts.problems.filter((problem) => problem.unfillable);
  if (unfillable.length > 0) {
    return `send it from a hand-authored flow that also signs as ${unfillable.map(({ slot }) => `\`${slot}\``).join(", ")}`;
  }
  const { floors, args, amounts } = sortArgs(instruction, evidence);
  const flow = needsFlow(args, evidence);
  if (flow) return flow;
  const entry = (name: string, kind: string, holds: AccountRole["holds"] | undefined) =>
    `\`[accounts.${tomlKey(name)}]\` with \`kind = ${tomlString(kind)}\`, \`space = ${(holds && holdsSpace(holds, facts)) ?? "<bytes>"}\`${holds ? holdsLines({ name, holds }).map((line) => `, \`${line}\``).join("") : ""}`;
  const known = mappings.flatMap(({ entry: name, role }) =>
    role && name !== undefined && !declared.some((account) => account.name === name) ? [entry(name, role.kind, role.holds)] : []
  );
  const already = accounts.problems.flatMap(({ slot }) => declared.filter(({ name }) => name === slot));
  const open = accounts.problems.filter(({ slot }) => !already.some(({ name }) => name === slot));
  const choices = unfilled.filter(({ fits }) => fits.length > 0);
  const unsized = accounts.mappings.filter(({ slot }) => unfilled.some((fill) => fill.slot === slot && fill.fits.length === 0));
  const entries = [
    ...unsized.map(({ slot, role }) => entry(slot, role!.kind, role!.holds)),
    ...open.map(({ slot, holds }) => entry(slot, "<agent or shared>", holds)),
    ...known,
    ...choices.flatMap(({ fits }) => fits.filter((fit) => !declared.some(({ name }) => name === fit.entry)).map((fit) => entry(fit.entry, fit.role.kind, fit.role.holds)))
  ];
  const unknown = open.some(({ holds }) => holds === undefined) && facts.accounts.length > 0;
  const undecided = undecidedAccounts(instruction, mappings, declared, evidence);
  const chosen = choices.map(({ slot, fits }): SlotMapping => ({ slot, how: "account", evidence: "guessed", basis: "the developer's choice", entry: `<${fits.length === 1 ? `${fits[0]!.entry} or another entry` : fits.map((fit) => fit.entry).join(" or ")}>` }));
  return (
    [
      ...already.map(({ name, kind }) => `\`${name}\` is declared as \`${kind}\`, for the instructions where that is known: check it is the one this instruction should take, or declare another and name it in \`account_entries\``),
      ...(entries.length > 0 ? [`declare ${entries.join("; ")}`] : [])
    ].join(". ") +
    (accounts.problems.length > 0 ? `. \`agent\` is one account per persona, \`shared\` one for all of them` : "") +
    `${entries.length + already.length === 0 ? "" : ". "}${unknown ? `Add \`idl_type\` when it holds one of ${facts.accounts.length > 5 ? "the IDL's account types" : facts.accounts.map(({ name }) => `\`${name}\``).join(", ")}. ` : ""}${entries.length + already.length === 0 ? "choose the entry and add" : "Then add"} ${addLine(instruction, [...mappings, ...chosen], amounts, floors)}` +
    (undecided ? `. Check first: ${undecided.what}` : "")
  );
}

function unmappedLine(entry: UnmappedInstruction): string {
  return `instruction \`${entry.instruction}\` — ${entry.reason}: ${entry.next}`;
}

function assumptions(accounts: DefaultedAccount[], instructions: DefaultedInstruction[], pdas: ReadonlyMap<string, UnlistedPda>): string[] {
  const lines: string[] = [];
  const sized = accounts.filter((account) => "idlType" in account.holds);
  if (sized.length > 0) {
    lines.push(
      `Account byte sizes are derived from the IDL: ${sized
        .map((account) => `\`${account.name}\` = ${account.space}`)
        .join(", ")} (declared \`size\`, else discriminator + the widest encoding of each field).`
    );
  }
  for (const account of accounts) {
    if (account.evidence === "guessed") lines.push(`GUESSED \`[accounts.${account.name}]\` is ${account.kind}: ${account.basis}.`);
  }
  const unlisted = accounts.filter((account) => pdas.has(account.slot));
  if (unlisted.length > 0) {
    lines.push(
      `The source seeds ${unlisted.map((account) => `\`${account.name}\``).join(", ")} as PDAs the IDL leaves out: setup must derive their addresses, as \`setup-gaps.json\` says for each.`
    );
  }
  for (const account of unlisted) {
    const same = pdas.get(account.slot)!.sameAs.filter((other) => other > account.name || !accounts.some(({ name }) => name === other));
    for (const other of same) lines.push(`\`${account.name}\` and \`${other}\` have the same seeds: setup must give both names one address.`);
  }
  for (const account of accounts) {
    const alike = accounts.filter(({ name, slot, kind, holds }) => name > account.name && slot === account.slot && kind === account.kind && JSON.stringify(holds) === JSON.stringify(account.holds));
    for (const other of alike.filter(({ is }) => !knownApart(account.is, is))) {
      const what = (one: DefaultedAccount) => `\`${one.name}\` (${identityText(one.is) || "which the source does not say"})`;
      lines.push(`The source does not say whether ${what(account)} and ${what(other)} are one account: if they are, setup must give both names one address.`);
    }
  }
  for (const instruction of instructions) {
    // A guessed entry has a line of its own above; one another instruction proves does not.
    const provenElsewhere = (mapping: SlotMapping) => accounts.some(({ name, evidence }) => name === mapping.entry && evidence === "proven");
    const guesses = instruction.accounts.filter((mapping) => mapping.evidence === "guessed" && (mapping.how !== "account" || provenElsewhere(mapping)));
    const said = guesses.map((mapping) => `\`${mapping.slot}\` ${GUESS_WORDING[mapping.how]} (${mapping.basis})`);
    if (instruction.amount !== undefined) said.push(`\`${instruction.amount}\` is the amount a persona sizes (its name)`);
    if (instruction.floors.length > 0) {
      said.push(`${instruction.floors.map((name) => `\`${name}\``).join(", ")} is a slippage floor (its name), sent as 0: a persona takes any price, so a run says nothing about slippage protection`);
    }
    if (!instruction.sourceRead) said.push("only the IDL was read, and its handler may need a signer or an account the IDL does not declare");
    if (said.length > 0) lines.push(`GUESSED \`${instruction.name}\`: ${said.join("; ")}.`);
  }
  lines.push(
    "No invariants or `[semantics]` are declared: those need protocol meaning the IDL does not carry. The `/riptide-assess` Skill authors them."
  );
  return lines;
}

const GUESS_WORDING: Record<SlotMapping["how"], string> = {
  actor: "is signed by the persona actor",
  address: "is at its fixed address",
  program: "is the well-known program of that name",
  derived: "is derived",
  left_out: "is left out",
  account: "is a declared account"
};

/**
 * The `[accounts]` entries that fill the slots. Slots of one name share an
 * entry while they hold the same kind of account; when instructions put
 * different ones there, the reading most of them share keeps the name and each
 * other reading gets an entry of its own, which its instructions name under
 * `account_entries`. A slot that fits more than one of them is not filled.
 */
function chooseRoles(candidates: Candidate[], facts: IdlFacts, unsupported: string[]) {
  // A name that signs is a wallet wherever it appears, unless it signs only to be created.
  const wallets = new Set(
    facts.instructions.flatMap((instruction) =>
      instruction.accounts.filter((slot) => slot.signer && !signsForItself(slot, instruction)).map((slot) => slot.name)
    )
  );
  const taken = new Set([...wallets, ...facts.instructions.flatMap((instruction) => instruction.accounts.map((slot) => slot.name))]);

  const uses = new Map<string, Use[]>();
  for (const { instruction, accounts } of candidates) {
    const usable = accounts.withheld === undefined && accounts.problems.length === 0;
    for (const mapping of accounts.mappings) {
      if (!mapping.role) continue;
      uses.set(mapping.slot, [...(uses.get(mapping.slot) ?? []), { instruction: instruction.name, role: mapping.role, mapping, usable }]);
    }
  }

  const accounts: DefaultedAccount[] = [];
  /** By slot and instruction: the entry that fills it, or the type init could not size. */
  const filled = new Map<string, { entry: string } | Omit<Unfilled, "slot">>();
  for (const [slot, all] of [...uses].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const { readings, unclear } = distinctReadings(all);
    const fits: Array<{ entry: string; reading: Reading }> = [];
    readings.forEach((reading, index) => {
      const { role } = reading;
      const entry = index === 0 && !wallets.has(slot) ? slot : freeName(slot, reading, readings, taken);
      const { holds } = role;
      const type = "idlType" in holds ? facts.accounts.find((account) => account.name === holds.idlType) : undefined;
      const space = holdsSpace(holds, facts);
      fits.push({ entry, reading });
      for (const use of reading.uses) {
        filled.set(
          useKey(slot, use.instruction),
          space === undefined ? { reason: `holds a \`${type!.name}\`, whose size the IDL does not fix`, fits: [] } : { entry }
        );
      }
      if (index > 0 && !reading.uses.some((use) => use.usable)) return;
      if (space === undefined) {
        unsupported.push(
          `account \`${type!.name}\` — byte size is not derivable from the IDL (dynamically sized or unresolved field types); declare \`[accounts.${entry}].space\` to model it`
        );
        return;
      }
      // They are one account whatever each instruction shows of it, so the one that proves it speaks for it.
      const { mapping } = reading.uses.find((use) => use.mapping.evidence === "proven") ?? reading.uses[0]!;
      accounts.push({
        name: entry,
        slot,
        kind: role.kind,
        space,
        holds,
        is: role.is,
        ...(mapping.evidence === "proven" ? { evidence: mapping.evidence, basis: mapping.basis, at: mapping.at } : { evidence: mapping.evidence, basis: mapping.basis, ...(mapping.at ? { at: mapping.at } : {}) }),
        usedBy: reading.uses.map((use) => use.instruction),
        observations:
          "decoder" in holds
            ? [{ field: DECODER_OBSERVES[holds.decoder], type: "uint" }]
            : (type?.fields ?? []).flatMap((field) => {
                const observed = observationTypeFor(field.type);
                return observed ? [{ field: field.name, type: observed }] : [];
              })
      });
    });
    for (const use of unclear) {
      const fitting = fits.filter(({ reading }) => roleKey(reading.role) === roleKey(use.role) && mayBe(use.role.is, reading.role.is));
      const named = fitting.map(({ entry, reading }) => {
        const what = identityText(reading.role.is);
        return `\`${entry}\` (${what ? `${what}, ` : ""}in ${reading.uses.map(({ instruction }) => `\`${instruction}\``).join(", ")})`;
      });
      filled.set(useKey(slot, use.instruction), {
        reason: `${use.role.is.open!.reason}${named.length > 0 ? `: it could be ${named.join(" or ")}${named.length === 1 ? ", or another" : ""}` : ""}`,
        fits: fitting.map(({ entry, reading }) => ({ entry, role: reading.role }))
      });
    }
  }

  return {
    accounts,
    /** The mapping with the entry that fills it, or why none does. */
    fill(mapping: SlotMapping, instruction: string): SlotMapping | Unfilled {
      if (!mapping.role) return mapping;
      const found = filled.get(useKey(mapping.slot, instruction))!;
      return "entry" in found ? { ...mapping, entry: found.entry } : { slot: mapping.slot, ...found };
    }
  };
}

/** A slot whose account is known and that no entry fills yet. */
interface Unfilled {
  slot: string;
  reason: string;
  /** The entries to choose between, when more than one fits. */
  fits: Array<{ entry: string; role: AccountRole }>;
}

interface Use {
  instruction: string;
  role: AccountRole;
  mapping: SlotMapping;
  /** Its other accounts resolve too, so an adapter can map the instruction. */
  usable: boolean;
}

interface Reading {
  role: AccountRole;
  uses: Use[];
}

/**
 * The different accounts one slot name stands for, the most used first, and
 * the uses the source leaves open. Uses are one account only when the source
 * gives them the same values: one that names no mint is not taken for the only
 * account whose mint is named.
 */
function distinctReadings(uses: Use[]): { readings: Reading[]; unclear: Use[] } {
  let readings: Reading[] = [];
  for (const use of uses.filter(({ role }) => !role.is.open)) {
    // A use can share one value with one reading and another with a second: then all three are one.
    const same = readings.filter((reading) => reading.uses.some((other) => sameRole(use.role, other.role)));
    const parts = [...same, { role: use.role, uses: [use] }];
    readings = [...readings.filter((reading) => !same.includes(reading)), { role: { ...use.role, is: allSaid(parts.map(({ role }) => role.is)) }, uses: parts.flatMap((part) => part.uses) }];
  }
  const count = (reading: Reading) => reading.uses.filter((use) => use.usable).length;
  return { readings: readings.sort((a, b) => count(b) - count(a)), unclear: uses.filter(({ role }) => role.is.open) };
}

function sameRole(left: AccountRole, right: AccountRole): boolean {
  return roleKey(left) === roleKey(right) && sameAccount(left.is, right.is);
}

const PARTS = ["mint", "authority", "address"] as const;

/** Everything any instruction says of one account. */
function allSaid(identities: AccountIdentity[]): AccountIdentity {
  return Object.fromEntries(
    PARTS.flatMap((part) => {
      const values = identities.flatMap((is) => is[part] ?? []);
      return values.length === 0 ? [] : [[part, { ...values[0]!, keys: [...new Set(values.flatMap(({ keys }) => keys))].sort() } satisfies KeyValue]];
    })
  );
}

function identityText(is: AccountIdentity): string {
  return PARTS.flatMap((part) => (is[part] && !is[part].keys.includes("actor") ? [part === "address" ? `it is ${is[part].shown}` : `${part} ${is[part].shown}`] : [])).join(", ");
}

function useKey(slot: string, instruction: string): string {
  return JSON.stringify([slot, instruction]);
}

/** A name for a second account under one slot name: after what sets it apart, else after an instruction that takes it. */
function freeName(slot: string, reading: Reading, readings: Reading[], taken: Set<string>): string {
  const others = readings.filter((other) => other !== reading);
  const nameOf = (is: AccountIdentity, part: (typeof PARTS)[number]) => /^`(?:\w+::)*([\w.]+)`/.exec(is[part]?.shown ?? "")?.[1]?.toLowerCase();
  const last = (name: string) => name.split(".").at(-1)!;
  const apart = PARTS.flatMap((part) => {
    const name = nameOf(reading.role.is, part);
    const names = others.flatMap((other) => nameOf(other.role.is, part) ?? []);
    if (name === undefined || names.length === 0 || names.includes(name)) return [];
    return names.some((other) => last(other) === last(name)) ? [`${slot}_${name.replaceAll(".", "_")}`] : [`${slot}_${last(name)}`];
  });
  const user = (reading.uses.find((use) => use.usable) ?? reading.uses[0]!).instruction;
  const names = [...apart, `${slot}_in_${user}`];
  let name = names.find((candidate) => !taken.has(candidate));
  for (let suffix = 2; name === undefined; suffix += 1) {
    const numbered = `${names.at(-1)}_${suffix}`;
    if (!taken.has(numbered)) name = numbered;
  }
  taken.add(name);
  return name;
}

function roleKey(role: AccountRole): string {
  return JSON.stringify([role.kind, Object.entries(role.holds)]);
}

function holdsSpace(holds: AccountRole["holds"], facts: IdlFacts): number | undefined {
  if ("address" in holds) return 0;
  if ("decoder" in holds) return DECODER_SPACE[holds.decoder];
  const type = facts.accounts.find((account) => account.name === holds.idlType);
  return type && accountSpace(type, facts);
}

function accountSpace(account: IdlAccountFacts, facts: IdlFacts): number | undefined {
  if (account.declaredSize !== undefined) return account.declaredSize;
  if (account.fields.length === 0) return undefined;
  const body = fixedFieldsSize(account.fields, facts);
  if (body === undefined) return undefined;
  return (account.discriminatorLength ?? DEFAULT_DISCRIMINATOR_BYTES) + body;
}

// ---------- args ----------

const AMOUNT_WORDS = new Set([
  "amount", "amounts", "shares", "qty", "quantity", "size", "lamports", "units", "tokens", "liquidity", "margin", "collateral", "assets", "stake"
]);

/** What about the accounts of a resolved instruction still takes a look at its handler. */
function undecidedAccounts(
  instruction: IdlInstructionFacts,
  mappings: SlotMapping[],
  declared: DefaultedAccount[],
  evidence: AccountEvidence
): { what: string; check: string } | undefined {
  const left = mappings.filter((mapping) => mapping.how === "left_out");
  const found: Array<{ what: string; check: string }> = [];
  // The generated sim fills a slot from the entry of its name, optional or not.
  for (const { slot } of left) {
    const entry = declared.find(({ name }) => name === slot);
    if (!entry) continue;
    const users = entry.usedBy.map((name) => `\`${name}\``).join(", ");
    found.push({
      what: `the generated sim sends \`${slot}\`, which the IDL makes optional, because \`[accounts.${tomlKey(slot)}]\` is declared for ${users}`,
      check: `to leave it out, rename that entry and name it for the slot in the \`account_entries\` of ${users}; then, or if a call should send it`
    });
  }
  if (evidence.readsRemaining(instruction)) {
    found.push({
      what: "its handler also reads `remaining_accounts`, which neither the IDL nor the accounts struct lists",
      check: "check which ones it needs; if it can do without"
    });
  }
  const written = left.filter(({ slot }) => !declared.some(({ name }) => name === slot) && instruction.accounts.some(({ name, writable }) => name === slot && writable));
  if (written.length > 0) {
    const names = written.map((mapping) => `\`${mapping.slot}\``).join(", ");
    found.push({ what: `it writes ${names}, which the IDL makes optional`, check: `check when its handler needs ${names}; if a call can leave it out` });
  }
  return found.length === 0 ? undefined : { what: found.map(({ what }) => what).join(", and "), check: found.map(({ check }) => check).join(", ") };
}

/** What to do about args no line in an adapter can give: a list, or a stored value that no literal follows. */
function needsFlow(args: ArgLeaf[], evidence: AccountEvidence): string | undefined {
  const lists = args.filter((arg) => typeof arg.type !== "string" && !("option" in arg.type) && !("defined" in arg.type));
  if (lists.length > 0) return `send it from a hand-authored flow: an adapter cannot write the list ${lists.map((arg) => `\`${arg.path}\``).join(", ")}`;
  const read = args.flatMap((arg) => {
    const field = evidence.mustEqual(argName(arg));
    return field === undefined ? [] : [`\`${arg.path}\` must equal \`${field}\``];
  });
  return read.length === 0 ? undefined : `send it from a hand-authored flow that reads the account first: ${read.join(" and ")}, and a fixed value stops matching when that changes`;
}

function sortArgs(instruction: IdlInstructionFacts, evidence: AccountEvidence): { floors: ArgLeaf[]; args: ArgLeaf[]; amounts: ArgLeaf[] } {
  const floors = instruction.args.filter((arg) => isSlippageLimit(arg) && !evidence.refusesZero(argName(arg)) && evidence.mustEqual(argName(arg)) === undefined);
  const args = instruction.args.filter((arg) => !floors.includes(arg));
  return { floors, args, amounts: args.filter(isAmount) };
}

/** The arg a persona's per-decision size goes into, or what init would have to invent to send the instruction. */
function planArgs(
  instruction: IdlInstructionFacts,
  mappings: SlotMapping[],
  undecided: { what: string; check: string } | undefined,
  evidence: AccountEvidence
): { amount?: string; floors: string[] } | { reason: string; next: string } {
  const { floors, args, amounts } = sortArgs(instruction, evidence);
  if (undecided) {
    return {
      reason: `its accounts are all known, but ${undecided.what}`,
      next: needsFlow(args, evidence) ?? `${undecided.check}, add ${addLine(instruction, mappings, amounts, floors)}`
    };
  }
  const zeroed = floors.map((arg) => arg.path);
  if (args.length === 0) return { floors: zeroed };
  if (args.length === 1 && amounts.length === 1) return { amount: amounts[0]!.path, floors: zeroed };

  const names = args.map((arg) => `\`${arg.path}\``).join(", ");
  const all = instruction.args.map((arg) => `\`${arg.path}\``).join(", ");
  return {
    reason:
      args.length === 1 ? `takes ${names}, which is not named like an amount and has no value init can derive` : `takes ${instruction.args.length} args (${all})`,
    next: needsFlow(args, evidence) ?? `choose the values and add ${addLine(instruction, mappings, amounts, floors)}; a value may be \`"@persona.<name>"\``
  };
}

function isAmount(arg: ArgLeaf): boolean {
  if (!isRuntimeAmountType(arg.type)) return false;
  const words = argWords(arg);
  return words.some((word) => AMOUNT_WORDS.has(word)) && !words.some((word) => NOT_AMOUNT_WORDS.has(word));
}

function argName(arg: ArgLeaf): string {
  return arg.path.split(".").at(-1)!;
}

/** What to add to map it: the `[instructions]` line, each value to choose as `<type>`. */
function addLine(instruction: IdlInstructionFacts, mappings: SlotMapping[], amounts: ArgLeaf[], floors: ArgLeaf[]): string {
  const amount = amounts.length === 1 ? amounts[0] : undefined;
  const rest = instruction.args.filter((arg) => arg !== amount);
  const parts = [`action = ${tomlString(instruction.name)}`];
  if (amount) parts.push(`amount = ${tomlString(amount.path)}`);
  if (rest.length > 0) parts.push(`args = { ${rest.map((arg) => `${argKey(arg.path)} = ${floors.includes(arg) ? "0" : placeholder(arg)}`).join(", ")} }`);
  const entries = renamedSlots(mappings);
  if (entries) parts.push(entries);
  const zeroed = floors.length === 0 ? "" : ` (${sentAsZero(floors.map((arg) => arg.path))})`;
  return `\`${tomlKey(instruction.name)} = { ${parts.join(", ")} }\` to [instructions] with an action and a persona weight for it${zeroed}`;
}

/** Init reads a slippage limit from a name, so whoever runs it decides whether 0 is right. */
export function sentAsZero(names: string[]): string {
  return `${names.map((name) => `\`${name}\``).join(", ")} ${names.length === 1 ? "is" : "are"} sent as 0: check whether this is your slippage limit`;
}

/** `account_entries = { slot = "entry" }` for the slots an entry of another name fills; `{}` still leaves optional accounts out. */
function renamedSlots(mappings: SlotMapping[]): string | undefined {
  const renamed = mappings.filter((mapping) => mapping.entry !== undefined && mapping.entry !== mapping.slot);
  if (renamed.length === 0) return mappings.some(({ how }) => how === "left_out") ? "account_entries = {}" : undefined;
  return `account_entries = { ${renamed.map(({ slot, entry }) => `${tomlKey(slot)} = ${tomlString(entry!)}`).join(", ")} }`;
}

function argKey(path: string): string {
  return path.includes(".") ? tomlString(path) : tomlKey(path);
}

function placeholder(arg: ArgLeaf): string {
  if (typeof arg.type === "string") return `<${arg.type}>`;
  return "option" in arg.type ? '"none"' : "<variant>";
}

function titleize(name: string): string {
  return name
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

/** With nothing mapped there is no action to weight: what the first `[instructions]` line needs beside it. */
const PERSONA_TO_WRITE = `# There is none yet, since nothing is mapped. With a line under [instructions], write:
#   [actions.<action>]
#   label = "<what the dashboard calls it>"
#
#   [personas.${DEFAULT_ACTOR_PERSONA.slug}]
#   label = "${DEFAULT_ACTOR_PERSONA.label}"
#   action_rate_multiplier = ${DEFAULT_ACTOR_PERSONA.actionRateMultiplier}
#   action_weights = { <action> = 1 }
#   triggers = []

`;

export interface RenderDefaultAdapterInput {
  programName: string;
  soName: string;
  idlRelPath: string;
  plan: DefaultAdapterPlan;
  /** What the file is good for now, one comment line each. */
  status: string[];
}

export function renderDefaultAdapter(input: RenderDefaultAdapterInput): string {
  const { plan, programName, soName, idlRelPath } = input;

  const accountBlocks = plan.accounts
    .map(
      (account) => `# ${account.evidence}: ${account.basis}${account.at === undefined ? "" : ` (${account.at})`}
[accounts.${tomlKey(account.name)}]
kind = "${account.kind}"
${[`space = ${account.space}`, ...holdsLines(account)].join("\n")}`
    )
    .join("\n\n");

  const instructionLines = plan.instructions
    .map((instruction) => {
      const amount =
        instruction.amount === undefined ? "" : `, amount = ${tomlString(instruction.amount)}`;
      const floors = instruction.floors.length === 0 ? "" : `, args = { ${instruction.floors.map((name) => `${argKey(name)} = 0`).join(", ")} }`;
      const renamed = renamedSlots(instruction.accounts);
      const accounts = renamed === undefined ? "" : `, ${renamed}`;
      return `# ${instruction.evidence}\n${tomlKey(instruction.name)} = { action = ${tomlString(instruction.action)}${amount}${floors}${accounts} }`;
    })
    .join("\n");

  const actionBlocks = plan.instructions
    .map(
      (instruction) => `[actions.${tomlKey(instruction.action)}]
label = ${tomlString(instruction.label)}
takes = [${[...(instruction.amount === undefined ? [] : [instruction.amount]), ...instruction.floors].map(tomlString).join(", ")}]`
    )
    .join("\n\n");

  const observedAccounts = plan.accounts.filter((account) => account.observations.length > 0);
  const declared = observedAccounts.filter((account) => "idlType" in account.holds);
  const splReads = observedAccounts
    .filter((account) => "decoder" in account.holds)
    .flatMap((account) =>
      account.observations.map(({ field, type }) => {
        const read = tomlString(`${account.name}.${field}`);
        return `${read} = { type = "${type}", from = ${read} }`;
      })
    );
  const observationsSection = [
    ...(observedAccounts.length === 0
      ? []
      : [
          `# Every observation below is a field of an account the mapped instructions
# touch. Remove any you do not want the dashboard and invariants to read.`
        ]),
    ...(splReads.length > 0 || declared.length === 0 ? ["[observations]", ...splReads] : []),
    ...(splReads.length > 0 && declared.length > 0 ? [""] : []),
    ...(declared.length > 0 ? ["[observations.auto]", `accounts = [${declared.map((account) => tomlString(account.name)).join(", ")}]`] : [])
  ].join("\n");

  const personaBlocks = plan.personas
    .map(
      (persona) => `[personas.${tomlKey(persona.slug)}]
label = ${tomlString(persona.label)}
action_rate_multiplier = ${persona.actionRateMultiplier}
action_weights = { ${Object.entries(persona.actionWeights)
        .map(([action, weight]) => `${tomlKey(action)} = ${weight}`)
        .join(", ")} }
triggers = []`
    )
    .join("\n\n");

  return `# Riptide adapter for ${programName}.
#
# Generated by \`riptide init\` from ${idlRelPath} and, when it is there, the
# program's source. An entry marked "proven" is declared by one of them; one
# marked "guessed" was read into a name, so check it before relying on a run.
# [lineage] records every guess, and everything left out with its next step.
#
# What a run over this adapter produces is simulation evidence over the
# inputs declared here — a bounded result, not a safety conclusion.
#
${input.status.map((line) => `# ${line}`).join("\n")}
#
# The \`/riptide-assess\` Skill authors what init leaves out: setup, personas,
# invariants, protocol semantics.

protocol = "generic"
program_so = "target/deploy/${soName}.so"
idl_path = "${idlRelPath}"

${accountBlocks}${accountBlocks.length > 0 ? "\n\n" : ""}[instructions]
${instructionLines}

# Populated from [observations.auto] when the adapter is loaded.
[state_mapping]

${actionBlocks}${actionBlocks.length > 0 ? "\n\n" : ""}${observationsSection}

# One program-agnostic actor spread evenly across the mapped actions: each
# flow it draws one action in proportion to action_weights.
# Behavioral archetypes need protocol meaning; the \`/riptide-assess\` Skill owns them.
${plan.personas.length === 0 ? PERSONA_TO_WRITE : ""}${personaBlocks}${personaBlocks.length > 0 ? "\n\n" : ""}[lineage]
idl_source = ${tomlString(idlRelPath)}
generator = "riptide init (IDL defaults)"
inferred_assumptions = [
${lineageEntries(plan.inferredAssumptions)}
]
unsupported_fields = [
${lineageEntries(plan.unsupportedFields)}
]
`;
}

/** One entry per line, or several for a line longer than the schema takes in one. */
function lineageEntries(lines: string[]): string {
  return lines
    .flatMap((line) => {
      const entries: string[] = [];
      let entry = "";
      for (const word of line.split(" ")) {
        if (Buffer.byteLength(`${entry} ${word}`) > ADAPTER_LINEAGE_TEXT_MAX_LEN) {
          entries.push(entry);
          entry = `(continued) ${word}`;
        } else entry = entry === "" ? word : `${entry} ${word}`;
      }
      return [...entries, entry];
    })
    .map((entry) => `  ${tomlString(entry)},`)
    .join("\n");
}

/** What the account holds, when its name alone does not say. */
function holdsLines({ name, holds }: Pick<DefaultedAccount, "name" | "holds">): string[] {
  if ("address" in holds) return [`address = ${tomlString(holds.address)}`];
  if ("decoder" in holds) return [`decoder = ${tomlString(holds.decoder)}`];
  return normalizeIdlName(holds.idlType) === normalizeIdlName(name) ? [] : [`idl_type = ${tomlString(holds.idlType)}`];
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlKey(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : tomlString(value);
}
