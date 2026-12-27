// A first [genesis] recipe drafted from the adapter and the program's IDL, for
// the agent to finish: the setup instructions the actions depend on, in the
// order their accounts need, with the IDL-derivable parts filled in. What the
// IDL cannot say (amounts, which actor signs, account balances) is left as a
// `<decide: ...>` placeholder that `sim generate` refuses, and listed.
import type { Adapter } from "../schemas/adapter.js";
import { entrySlots } from "./entry-slots.js";
import type { GenericIdl, GenericInstruction } from "./idl.js";
import { argRustType } from "./render-flows.js";
import { planInstructionResolution, type ResolvePlan } from "./resolve-plan.js";
import { wellKnownPubkey } from "./well-known.js";

export interface RecipeDraft {
  /** `[[genesis.*]]` tables to append to the adapter. */
  toml: string;
  /** What the draft could not decide, one sentence each. */
  decisions: string[];
}

type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };

interface Planned {
  instruction: GenericInstruction;
  plan: ResolvePlan;
  /** Writable accounts the IDL derives as PDAs: what this step may create. The IDL does not tell creating from changing. */
  creates: string[];
  /** Every account the IDL derives as a PDA, created or not: what later steps can refer to. */
  derives: string[];
}

const IDENTITY_NAMES = new Set(["admin", "authority", "owner", "creator", "maker", "payer", "initializer"]);
const isMint = (name: string) => /(^|_)mint(_|$)/.test(name);
const placeholder = (what: string) => `<decide: ${what}>`;

export function draftRecipe(adapter: Adapter, idl: GenericIdl): RecipeDraft {
  const decisions: string[] = [];
  const mapped = new Set(Object.keys(adapter.instructions));
  const planned = new Map<string, Planned>();
  for (const instruction of idl.instructions) {
    const plan = planInstructionResolution(instruction, idl);
    if (!plan) continue;
    const writable = new Set(instruction.accounts.filter((account) => account.writable).map((account) => account.name));
    const derives = plan.steps.filter((step) => step.how === "pda").map((step) => step.account);
    const creates = derives.filter((account) => writable.has(account));
    planned.set(instruction.name, { instruction, plan, creates, derives });
  }

  // The accounts the sim needs to exist: every role, and every account a mapped
  // action is handed rather than derives.
  const { slotsOf, isShared } = entrySlots(adapter, idl);
  const needed: string[] = Object.keys(adapter.accounts).flatMap(slotsOf);
  for (const name of mapped) {
    const entry = planned.get(name);
    if (entry) needed.push(...supplied(entry));
  }

  // Choose, for each needed account no step creates yet, the one unmapped
  // instruction that creates it; what that step is handed is needed in turn.
  // Two that create an account of one name may create two accounts, so neither is chosen.
  const chosen: Planned[] = [];
  const producedBy = new Map<string, string>();
  const creators = (account: string) => [...planned.values()].filter((entry) => !mapped.has(entry.instruction.name) && entry.creates.includes(account));
  const choices = (account: string) => {
    const names = creators(account).map((entry) => entry.instruction.name);
    return names.length > 1 ? names : [];
  };
  for (let index = 0; index < needed.length; index += 1) {
    const account = needed[index]!;
    if (producedBy.has(account) || isMint(account)) continue;
    const [creator, other] = creators(account);
    if (!creator || other || chosen.includes(creator)) continue;
    chosen.push(creator);
    for (const derived of creator.derives) {
      if (!producedBy.has(derived) && choices(derived).length === 0) producedBy.set(derived, creator.instruction.name);
    }
    needed.push(...supplied(creator));
  }
  const steps = order(chosen, producedBy);

  const mints = new Set<string>();
  const stepTables: Array<Record<string, TomlValue>> = [];
  for (const step of steps) {
    const name = step.instruction.name;
    const signers: Record<string, TomlValue> = {};
    const accounts: Record<string, TomlValue> = {};
    for (const account of step.instruction.accounts) {
      if (account.signer) {
        signers[account.name] = "admin";
        continue;
      }
      if (!step.plan.free.includes(account.name) || wellKnownPubkey(account.name)) continue;
      const producer = isShared(account.name) ? undefined : producedBy.get(account.name);
      if (producer && producer !== name) accounts[account.name] = `@${producer}.${account.name}`;
      else if (isMint(account.name)) {
        mints.add(account.name);
        accounts[account.name] = `@${account.name}`;
      } else if (IDENTITY_NAMES.has(account.name)) accounts[account.name] = "admin";
      else {
        accounts[account.name] = placeholder("an account reference");
        const from = choices(account.name);
        decisions.push(
          from.length > 0
            ? `\`${name}\` takes \`${account.name}\`, which ${from.map((step) => `\`${step}\``).join(" and ")} may each create: add the step that creates the one it needs, and bind it to that`
            : `\`${name}\` takes \`${account.name}\`, which no drafted step creates: bind it to a fixture, a step's account or an identity`
        );
      }
    }
    for (const seat of Object.keys(signers)) {
      for (const account of step.creates.filter((name) => name.startsWith(`${seat}_`))) {
        decisions.push(
          `\`${name}\` uses \`${account}\`, derived from its signer \`${seat}\`: if the step spends tokens from it, add a funded token_account fixture owned by that signer`
        );
      }
    }
    if (Object.keys(signers).length > 0) {
      decisions.push(
        `\`${name}\` signs as admin (${Object.keys(signers).join(", ")}); where each actor should run it, add for_each and sign as \`$actor\``
      );
    }
    const args: Record<string, TomlValue> = {};
    for (const arg of step.instruction.args) {
      const ty = argRustType(arg.type);
      if (ty === "Pubkey") args[arg.name] = { gen: "pubkey", name: arg.name };
      else if (ty === "u64" && /(^|_)(id|nonce|seed)$/.test(arg.name)) args[arg.name] = { gen: "u64", name: arg.name };
      else {
        args[arg.name] = placeholder(`${ty} value`);
        decisions.push(`set \`${name}\`'s \`${arg.name}\` (${ty}): the IDL does not say what value tick 0 needs`);
      }
    }
    const table: Record<string, TomlValue> = { id: name, instruction: name };
    if (Object.keys(signers).length > 0) table.signers = signers;
    if (Object.keys(accounts).length > 0) table.accounts = accounts;
    if (Object.keys(args).length > 0) table.args = args;
    if (step.creates.length > 0) table.expect = step.creates.map((account) => ({ account: `@${name}.${account}`, exists: true }));
    if (step.creates.length > 0) {
      decisions.push(
        `${step.creates.map((account) => `\`${account}\``).join(", ")} may be created by \`${name}\`: the IDL lists a writable PDA, created there or only changed. If one is only changed, add the step that creates it before this one`
      );
    }
    stepTables.push(table);
  }

  const actors = Object.keys(adapter.personas).map((persona) => ({ id: persona, persona }));
  if (actors.length > 0) decisions.push("one actor per persona: name them and add more actors as the scenario needs");
  else decisions.push("the adapter declares no personas: add one and an actor running it");
  // Decimals change what every raw amount means, so the draft never guesses them.
  const fixtures: Array<Record<string, TomlValue>> = [...mints]
    .sort()
    .map((id) => ({ id, kind: "mint", decimals: placeholder(`decimals of the ${id} mint, 0 to 9`) }));
  if (mints.size > 0) decisions.push(`mint decimals (${[...mints].sort().join(", ")}): set what the program and its token amounts assume`);
  decisions.push("token accounts the actors spend from are not drafted: add a token_account fixture with for_each over the actors");

  const exports: Array<Record<string, TomlValue>> = [];
  for (const [role, definition] of Object.entries(adapter.accounts)) {
    if (definition.address) continue;
    const sources = slotsOf(role).flatMap((slot) => {
      const producer = producedBy.get(slot);
      const from = producer ? `@${producer}.${slot}` : mints.has(slot) ? `@${slot}` : undefined;
      return from ? [{ slot, from }] : [];
    });
    // A step's account is this role's only when no other role shares its slot.
    const open = slotsOf(role).flatMap((slot) => choices(slot).map((step) => `\`@${step}.${slot}\``));
    const from = open.length === 0 && sources.length === 1 && !isShared(sources[0]!.slot) ? sources[0]!.from : undefined;
    if (definition.kind === "agent") {
      decisions.push(`[accounts].${role} is per actor: export it with per_actor = true from a for_each fixture or step, or bind it`);
    } else if (from) exports.push({ role, from });
    else if (open.length > 0) {
      decisions.push(
        `[accounts].${role}: it may be ${[...open, ...sources.map((source) => `\`${source.from}\``)].join(" or ")}, and the IDL does not say which: add the step that creates it, and export it from that step`
      );
    }
    else if (sources.length > 0) {
      decisions.push(
        `[accounts].${role}: it may be ${sources.map((source) => `\`${source.from}\``).join(" or ")}, but ` +
          `${sources.length > 1 ? "it fills more than one slot" : `another entry fills \`${sources[0]!.slot}\` too`}, so the draft does not choose: export it from the step that creates it`
      );
    }
    else decisions.push(`[accounts].${role}: no drafted step creates it; export it from the fixture or step that does, or bind it per actor`);
  }

  const toml = [
    ...actors.map((actor) => table("genesis.actors", actor)),
    ...fixtures.map((fixture) => table("genesis.fixtures", fixture)),
    ...stepTables.map((step) => table("genesis.steps", step)),
    ...exports.map((entry) => table("genesis.exports", entry))
  ].join("\n");
  return { toml, decisions };
}

/** The accounts an instruction is handed rather than derives: not signers, not programs. */
function supplied(entry: Planned): string[] {
  const signers = new Set(entry.instruction.accounts.filter((account) => account.signer).map((account) => account.name));
  return entry.plan.free.filter((name) => !signers.has(name) && !wellKnownPubkey(name));
}

/** Steps in dependency order: one that creates an account another is handed runs first; IDL order otherwise. */
function order(chosen: Planned[], producedBy: Map<string, string>): Planned[] {
  const byIdlOrder = [...chosen];
  const done: Planned[] = [];
  while (done.length < byIdlOrder.length) {
    const ready = byIdlOrder.find(
      (entry) =>
        !done.includes(entry) &&
        supplied(entry).every((account) => {
          const producer = producedBy.get(account);
          return !producer || producer === entry.instruction.name || done.some((step) => step.instruction.name === producer);
        })
    );
    done.push(ready ?? byIdlOrder.find((entry) => !done.includes(entry))!);
  }
  return done;
}

function table(name: string, fields: Record<string, TomlValue>): string {
  const lines = [`[[${name}]]`];
  for (const [key, value] of Object.entries(fields)) lines.push(`${key} = ${tomlValue(value)}`);
  return `${lines.join("\n")}\n`;
}

function tomlValue(value: TomlValue): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  return `{ ${Object.entries(value)
    .map(([key, inner]) => `${key} = ${tomlValue(inner)}`)
    .join(", ")} }`;
}
