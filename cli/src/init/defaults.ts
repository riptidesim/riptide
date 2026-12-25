// Build the adapter init can write from IDL-declared facts.
//
// The rule this module enforces: write down only what the IDL declares,
// and record everything else as a residual under `[lineage]` so the gap
// is machine-readable instead of a comment a human has to notice. A
// conservative "not derivable" always beats a plausible guess — the
// agent tier (the `/riptide-assess` Skill) is the escape hatch for the rest.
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
  type IdlAccountSlot,
  type IdlFacts,
  type IdlInstructionFacts
} from "./idl-facts.js";
import { accountCoveredWithoutBinding } from "../sim/account-coverage.js";
import { DEFAULT_ACTOR_PERSONA } from "./personas-catalog.js";

export interface DefaultedAccount {
  /** Adapter key — the instruction account slot name. */
  name: string;
  kind: "agent" | "shared";
  space: number;
  /** IDL account type this slot resolved to. */
  idlAccount: string;
  observations: Array<{ field: string; type: "int" | "uint" | "bool" | "pubkey" }>;
}

export interface DefaultedInstruction {
  name: string;
  action: string;
  label: string;
  /** IDL arg bound to the runtime's per-decision amount, when there is one. */
  amount?: string;
  takes: string[];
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

// Field names that make an account per-actor rather than global. The
// signal is a declared `pubkey` field, not the account's name, so a
// `pool` that stores an `owner` is still read as an agent account.
const AGENT_OWNER_FIELDS = new Set([
  "owner",
  "authority",
  "user",
  "trader",
  "player",
  "wallet",
  "delegate"
]);

/**
 * The adapter init can write from the IDL alone, and why it left out what it
 * did. With no account and no instruction the caller keeps the thin scaffold.
 */
export function planDefaultAdapter(facts: IdlFacts): DefaultAdapterPlan {
  const inferredAssumptions: string[] = [];
  const unsupportedFields: string[] = [];

  const accounts = planAccounts(facts, unsupportedFields);
  const declared = new Map(accounts.map((account) => [account.name, account]));
  const { mapped: instructions, unmapped } = planInstructions(facts, declared);
  unsupportedFields.push(...unmapped.map(unmappedLine));

  // Only accounts an instruction actually touches stay in the adapter;
  // an unreferenced account would widen the observed surface without
  // anything ever writing to it.
  const touched = new Set(
    facts.instructions
      .filter((instruction) => instructions.some((mapped) => mapped.name === instruction.name))
      .flatMap((instruction) => instruction.accounts.map((slot) => slot.name))
  );
  // With nothing mapped yet, every account stays: whoever maps the first
  // instruction needs its size.
  const liveAccounts =
    instructions.length === 0 ? accounts : accounts.filter((account) => touched.has(account.name));

  if (liveAccounts.length > 0) {
    inferredAssumptions.push(
      `Account byte sizes are derived from the IDL: ${liveAccounts
        .map((account) => `\`${account.name}\` = ${account.space}`)
        .join(", ")} (declared \`size\`, else discriminator + fixed-width Borsh fields).`
    );
    inferredAssumptions.push(
      "`kind` is read from the account's declared fields: an account carrying an owner/authority pubkey is treated as per-agent state, everything else as shared state."
    );
  }
  if (instructions.length > 0) {
    inferredAssumptions.push(
      "Every mapped instruction resolves all of its IDL account slots against `[accounts]`, a declared address, a signer seat, a well-known program/sysvar, or the PDA seeds and `has_one` relations its generated `resolve` derives; nothing else was mapped."
    );
  }
  inferredAssumptions.push(
    "No invariants or `[semantics]` are declared: those need protocol meaning the IDL does not carry. The `/riptide-assess` Skill authors them."
  );

  const personas =
    instructions.length === 0
      ? []
      : [
          {
            slug: DEFAULT_ACTOR_PERSONA.slug,
            label: DEFAULT_ACTOR_PERSONA.label,
            actionRateMultiplier: DEFAULT_ACTOR_PERSONA.actionRateMultiplier,
            actionWeights: Object.fromEntries(
              instructions.map((instruction) => [instruction.action, 1])
            )
          }
        ];

  return {
    accounts: liveAccounts,
    instructions,
    unmapped,
    personas,
    inferredAssumptions,
    unsupportedFields
  };
}

function unmappedLine(entry: UnmappedInstruction): string {
  return `instruction \`${entry.instruction}\` — ${entry.reason}: ${entry.next}`;
}

function planAccounts(facts: IdlFacts, unsupported: string[]): DefaultedAccount[] {
  const byNormalizedName = new Map(
    facts.accounts.map((account) => [normalizeIdlName(account.name), account])
  );
  // A signer slot is a wallet, not a program-owned data account, even when its
  // name matches an IDL account type (a `contributor` signer beside a
  // `Contributor` record), unless it signs only to be created.
  const slotNames = new Set<string>();
  const wallets = new Set<string>();
  for (const instruction of facts.instructions) {
    for (const slot of instruction.accounts) {
      if (!slot.signer) slotNames.add(slot.name);
      else if (!signsAsNewAccount(slot, instruction)) wallets.add(slot.name);
    }
  }
  for (const name of wallets) slotNames.delete(name);

  const planned: DefaultedAccount[] = [];
  const rejected = new Set<string>();
  for (const slot of [...slotNames].sort()) {
    const idlAccount = byNormalizedName.get(normalizeIdlName(slot));
    if (!idlAccount) continue;

    const space = accountSpace(idlAccount, facts);
    if (space === undefined) {
      if (!rejected.has(idlAccount.name)) {
        rejected.add(idlAccount.name);
        unsupported.push(
          `account \`${idlAccount.name}\` — byte size is not derivable from the IDL (dynamically sized or unresolved field types); declare \`[accounts.${slot}].space\` to model it`
        );
      }
      continue;
    }

    planned.push({
      name: slot,
      kind: accountKind(idlAccount),
      space,
      idlAccount: idlAccount.name,
      observations: idlAccount.fields.flatMap((field) => {
        const type = observationTypeFor(field.type);
        return type ? [{ field: field.name, type }] : [];
      })
    });
  }
  return planned;
}

/**
 * A data account created at a fresh keypair signs once, for its own creation:
 * written, and beside the signer that pays for it. A wallet signs alone or
 * read-only.
 */
function signsAsNewAccount(slot: IdlAccountSlot, instruction: IdlInstructionFacts): boolean {
  return (
    slot.signer && slot.writable && instruction.accounts.some((other) => other.signer && other.name !== slot.name)
  );
}

function accountSpace(account: IdlAccountFacts, facts: IdlFacts): number | undefined {
  if (account.declaredSize !== undefined) return account.declaredSize;
  if (account.fields.length === 0) return undefined;
  const body = fixedFieldsSize(account.fields, facts.typeFields);
  if (body === undefined) return undefined;
  return (account.discriminatorLength ?? DEFAULT_DISCRIMINATOR_BYTES) + body;
}

function accountKind(account: IdlAccountFacts): "agent" | "shared" {
  const hasOwnerKey = account.fields.some(
    (field) =>
      observationTypeFor(field.type) === "pubkey" &&
      AGENT_OWNER_FIELDS.has(normalizeIdlName(field.name))
  );
  return hasOwnerKey ? "agent" : "shared";
}

function planInstructions(
  facts: IdlFacts,
  declared: Map<string, DefaultedAccount>
): { mapped: DefaultedInstruction[]; unmapped: UnmappedInstruction[] } {
  const mapped: DefaultedInstruction[] = [];
  const unmapped: UnmappedInstruction[] = [];

  for (const instruction of facts.instructions) {
    const created = instruction.accounts.filter((slot) => slot.signer && declared.has(slot.name));
    if (created.length > 0) {
      unmapped.push({
        instruction: instruction.name,
        reason: `creates ${created.map((slot) => `\`${slot.name}\``).join(", ")}, which signs with its own new key`,
        next: "call it in tick-0 setup, signed by that keypair, not as a persona action"
      });
      continue;
    }

    const derived = facts.derivedAccounts.get(instruction.name) ?? new Set<string>();
    const unresolved = instruction.accounts
      .filter((slot) => !declared.has(slot.name) && !accountCoveredWithoutBinding(slot, derived))
      .map((slot) => slot.name);
    if (unresolved.length > 0) {
      const types = facts.accounts.map((account) => `\`${account.name}\``);
      unmapped.push({
        instruction: instruction.name,
        reason:
          `account slot(s) ${unresolved.map((name) => `\`${name}\``).join(", ")} could not be resolved from the IDL` +
          (types.length > 0
            ? ` (a slot is matched to the IDL account type of the same name; this IDL's types are ${types.join(", ")})`
            : ""),
        next: "declare each under `[accounts]` with its `space`"
      });
      continue;
    }

    const binding = amountBinding(instruction);
    if (binding === "unsupported") {
      unmapped.push({
        instruction: instruction.name,
        reason: `takes ${instruction.args.length} args (${instruction.args.map((arg) => `\`${arg.name}\``).join(", ")})`,
        next: 'map it with `amount = "<arg>"` and the other args under `args`, as literals or `"@persona.<name>"` values'
      });
      continue;
    }

    mapped.push({
      name: instruction.name,
      action: instruction.name,
      label: titleize(instruction.name),
      amount: binding,
      takes: binding === undefined ? [] : [binding]
    });
  }

  return { mapped, unmapped };
}

/**
 * The IDL arg the runtime binds its per-decision amount to. `undefined`
 * for a no-arg instruction, `"unsupported"` when binding would require
 * inventing a literal for a second arg or for a non-numeric one.
 */
function amountBinding(instruction: IdlInstructionFacts): string | undefined | "unsupported" {
  if (instruction.args.length === 0) return undefined;
  if (instruction.args.length > 1) return "unsupported";
  const arg = instruction.args[0]!;
  return isRuntimeAmountType(arg.type) ? arg.name : "unsupported";
}

function titleize(name: string): string {
  return name
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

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
      (account) => `[accounts.${tomlKey(account.name)}]
kind = "${account.kind}"
space = ${account.space}`
    )
    .join("\n\n");

  const instructionLines = plan.instructions
    .map((instruction) => {
      const amount =
        instruction.amount === undefined ? "" : `, amount = ${tomlString(instruction.amount)}`;
      return `${tomlKey(instruction.name)} = { action = ${tomlString(instruction.action)}${amount} }`;
    })
    .join("\n");

  const actionBlocks = plan.instructions
    .map(
      (instruction) => `[actions.${tomlKey(instruction.action)}]
label = ${tomlString(instruction.label)}
takes = [${instruction.takes.map(tomlString).join(", ")}]`
    )
    .join("\n\n");

  const observedAccounts = plan.accounts.filter((account) => account.observations.length > 0);
  const observationsSection =
    observedAccounts.length === 0
      ? `[observations]`
      : `# Every observation below is an IDL-declared field on an account the
# mapped instructions touch. Remove any you do not want the dashboard and
# invariants to read.
[observations.auto]
accounts = [${observedAccounts.map((account) => tomlString(account.name)).join(", ")}]`;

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
# Generated by \`riptide init\` from ${idlRelPath}. Every entry below is
# derived from a fact the IDL declares; anything Riptide could not derive
# is recorded under [lineage] rather than left as a comment to notice.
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
${personaBlocks}${personaBlocks.length > 0 ? "\n\n" : ""}[lineage]
idl_source = ${tomlString(idlRelPath)}
generator = "riptide init (IDL defaults)"
inferred_assumptions = [
${plan.inferredAssumptions.map((line) => `  ${tomlString(line)},`).join("\n")}
]
unsupported_fields = [
${plan.unsupportedFields.map((line) => `  ${tomlString(line)},`).join("\n")}
]
`;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlKey(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : tomlString(value);
}
