import {
  accountEntryFor,
  type Adapter,
  type AccountDefinition,
  type ArgLiteral,
  type InstructionMapping
} from "../schemas/adapter.js";
import {
  planGenesis,
  type GenesisAccountStep,
  type GenesisPlan,
  type GenesisSeed
} from "./genesis.js";
import { definedTypeOf, type GenericIdl, type GenericInstruction, type GenericInstructionAccount, type GenericTypeRef } from "./idl.js";
import { argLeaves, structFields } from "./arg-leaves.js";
import { rustTypeName } from "./render-types.js";
import { planInstructionResolution, type ResolvePlan } from "./resolve-plan.js";
import { AccountLayouts } from "./account-layout.js";
import { placeAccountField } from "./render-invariants.js";
import { compareCodePoints } from "../compare.js";
import { actorFillsSignerSeat } from "./signer-seats.js";
import { decodeBase58 } from "./manifest.js";
import { wellKnownPubkey } from "./well-known.js";

export type PersonaDefinition = Adapter["personas"][string];

/**
 * Render `flows.rs`. When the adapter declares `[personas]` + `[[instructions]]`
 * the generated file drives the real program with the persona brain: it builds
 * a `Vec<Agent>` from the declared personas, emits a `GeneratedExecutor`
 * implementing `ActionExecutor` (one `RuntimeAction::Custom` per mapped action,
 * resolving each IDL instruction account to an `AccountMeta`), and a
 * `guided_flow` that drives them through `step_personas`.
 *
 * `init` is classified by [`planGenesis`]. When the tick-0 genesis is derivable
 * from declared adapter facts it is emitted fully wired (funded actors + every
 * reached `[accounts]` entry allocated at its declared `space`). When it is not,
 * `init` keeps the documented `// TODO(setup):` skeleton, `sim.actors` stays
 * empty, `guided_flow` is a clean no-op, and `setup-gaps.json` names each
 * unresolved seam.
 *
 * Falls back to the historical no-op stub when the adapter declares no personas
 * or no instructions.
 */
/**
 * The authored half of the sim crate, `src/flows.rs`: the tick-0 `init`, the
 * persona observation and `guided_flow`. `riptide sim generate` writes it once
 * and preserves it afterwards. Everything derived from the adapter's personas
 * and instruction mappings lives in `src/executor.rs` ({@link renderExecutor}),
 * which every generate rewrites, so an adapter change always reaches the sim.
 */
export function renderFlows(adapter: Adapter, idl: GenericIdl, plan?: GenesisPlan): string {
  const model = analyzeExecutor(adapter, idl);
  if (!model) return renderFlowsStub();
  return assembleFlows(model, plan ?? planGenesis(adapter, idl));
}

/**
 * `src/flows.rs` for a recipe adapter: `src/genesis.rs` builds tick 0, so the
 * authored half is `after_genesis` (anything the recipe cannot express),
 * the persona observation and `guided_flow`.
 */
const OBSERVE_FN = `/// What each persona sees before it decides. \`declared\` already holds every
/// observation the adapter reads with \`from = "<account>.<field>"\`
/// (\`[observations.vault_a] type = "uint", from = "vault.amount"\`). Add any
/// other observation a trigger compares with \`.observe(..)\`; one that is
/// missing fails the flow, naming the key.
fn observe(_world: &mut World, _agent: &Agent, declared: ObservationBuilder) -> AgentObservation {
    declared.build()
}`;

export function renderRecipeFlows(): string {
  return `// Persona-driven flows over the tick 0 the adapter's [genesis] recipe builds.
//
// This file is yours: \`riptide sim generate\` writes it once and never again.
// src/genesis.rs (the recipe) and src/executor.rs (personas and actions) are
// generated from the adapter on every generate.
#![allow(dead_code)]
use riptide_sim::anyhow::Result;
use riptide_sim::kernel::persona::{Agent, AgentObservation};
use riptide_sim::{ObservationBuilder, World};
use crate::executor::{declared_observations, drive_personas};
use crate::Simulation;

/// Runs once, after every recipe step and its checks: setup the recipe cannot
/// express (a clock, an oracle price). The recipe has already built the actors.
pub fn after_genesis(_sim: &mut Simulation) -> Result<()> {
    Ok(())
}

${OBSERVE_FN}

/// One flow: every actor observes, decides and executes once.
pub fn guided_flow(sim: &mut Simulation) -> Result<()> {
    let declared = declared_observations(sim);
    drive_personas(sim, move |world, agent| {
        let builder = declared(world, agent);
        observe(world, agent, builder)
    })
}
`;
}

/** An adapter observation the generated sim reads from an account: `[observations.<name>] from = "<role>.<field>"`. */
export interface ObservationRead {
  name: string;
  account: string;
  isAgent: boolean;
  layout: { offset: number; width: number; signed: boolean };
  /** Set when a recipe binding fills the entry for some actor: for each actor, in recipe order, the seats it is sent in. */
  seats?: Seat[][];
  /** An account that does not exist reads as 0 (`missing = "zero"`), rather than leaving the observation unavailable. */
  missingZero: boolean;
}

function observationType(definition: unknown): string | undefined {
  if (typeof definition === "string") return definition;
  if (definition && typeof definition === "object" && "type" in definition) return String(definition.type);
  return undefined;
}

/**
 * Why an observation of `type` cannot hold a field stored as `stored`, or
 * undefined when it can: a `uint` reads an unsigned integer, an `int` a
 * signed one or an unsigned one narrower than 64 bits, neither a 128-bit one.
 */
export function observationTypeMismatch(type: string, stored: string): string | undefined {
  const integer = /^([ui])(8|16|32|64|128)$/.exec(stored);
  if (!integer) return `a ${stored}, not an integer: read a numeric field`;
  const [, sign, bits] = integer;
  if (bits === "128") return `a ${stored}, wider than an observation's 64 bits, so distinct values would read alike: read a 64-bit field`;
  if (type === "uint" && sign === "i") return `a signed ${stored}: declare the observation \`type = "int"\``;
  if (type === "int" && sign === "u" && Number(bits) >= 64) {
    return `an unsigned ${stored} an int cannot hold: declare the observation \`type = "uint"\``;
  }
  return undefined;
}

/** Every `from` observation and readable `[observations.auto]` field, placed in its account's bytes, and why each one that cannot be is not. */
export function declaredObservationReads(adapter: Adapter, idl: GenericIdl): { reads: ObservationRead[]; problems: string[] } {
  const layouts = new AccountLayouts(idl);
  const reads: ObservationRead[] = [];
  const problems: string[] = [];
  for (const [name, definition] of Object.entries(adapter.observations).sort(([a], [b]) => compareCodePoints(a, b))) {
    if (!definition || typeof definition !== "object" || !("from" in definition) || typeof definition.from !== "string") continue;
    const [account, field] = definition.from.split(".") as [string, string];
    const placed = placeAccountField(adapter, layouts, account, field);
    const missingZero = "missing" in definition && definition.missing === "zero";
    const mismatch = placed.layout && observationTypeMismatch(String(definition.type), placed.stored);
    if (mismatch) problems.push(`[observations].${name}: it reads ${definition.from}, ${mismatch}`);
    else if (placed.layout) reads.push({ name, account, isAgent: adapter.accounts[account]?.kind === "agent", layout: placed.layout, missingZero });
    else problems.push(`[observations].${name}: ${placed.problem}`);
  }
  // [observations.auto] fields are named `<account>.<field>` already: read each
  // numeric one an [accounts] role holds and a layout places.
  for (const [key, name] of Object.entries(adapter.state_mapping).sort(([a], [b]) => compareCodePoints(a, b))) {
    const [account, field, ...rest] = key.split(".");
    const type = observationType(adapter.observations[name]);
    if (!account || !field || rest.length > 0 || !(account in adapter.accounts) || (type !== "uint" && type !== "int")) continue;
    if (reads.some((read) => read.name === name)) continue;
    const placed = placeAccountField(adapter, layouts, account, field);
    if (placed.layout && !observationTypeMismatch(type, placed.stored)) reads.push({ name, account, isAgent: adapter.accounts[account]?.kind === "agent", layout: placed.layout, missingZero: false });
  }
  return { reads, problems };
}

/** What each recipe binding fills, by the `[accounts]` entry it stands in for. */
export function boundEntries(adapter: Adapter): Array<{ entry: string; slot: string; instruction: string; actor: string; account: string }> {
  return (adapter.genesis?.bindings ?? []).flatMap((binding) => {
    const mapping = adapter.instructions[binding.instruction];
    return Object.entries(binding.accounts).map(([slot, account]) => ({
      entry: mapping ? accountEntryFor(mapping, slot) : slot,
      slot,
      instruction: binding.instruction,
      actor: binding.actor,
      account: String(account)
    }));
  });
}

/**
 * Shared roles an observation reads that the recipe binds for some actors but
 * not others: those others read the role's export, which may be another
 * actor's account (Carla's derived vault read as Ana's exported one).
 */
export function partlyBoundObservations(adapter: Adapter, idl: GenericIdl): Array<{ role: string; unbound: string[] }> {
  const genesis = adapter.genesis;
  if (!genesis || genesis.bindings.length === 0) return [];
  const roles = new Set(
    declaredObservationReads(adapter, idl)
      .reads.filter((read) => !read.isAgent)
      .map((read) => read.account)
  );
  const found: Array<{ role: string; unbound: string[] }> = [];
  const bindings = boundEntries(adapter);
  for (const role of [...roles].sort(compareCodePoints)) {
    const bound = new Set(bindings.filter((binding) => binding.entry === role).map((binding) => binding.actor));
    if (bound.size === 0) continue;
    const unbound = genesis.actors.map((actor) => actor.id).filter((id) => !bound.has(id));
    if (unbound.length > 0) found.push({ role, unbound });
  }
  return found;
}

/** One place an instruction takes an account. */
interface Seat {
  instruction: string;
  slot: string;
  /** The recipe binding that fills it for the actor; else it is filled from the entry's export. */
  bound?: string;
}

/**
 * The seats where `actor`'s transactions take `entry`: those its bindings fill,
 * and those of the instructions its persona sends that the executor fills from
 * the export. A derived slot that no binding names is neither.
 */
function sentSeats(adapter: Adapter, idl: GenericIdl, entry: string, actor: { id: string; persona: string }): Seat[] {
  const bindings = boundEntries(adapter).filter((binding) => binding.actor === actor.id && binding.entry === entry);
  const seats: Seat[] = bindings.map(({ instruction, slot, account }) => ({ instruction, slot, bound: account }));
  const persona = adapter.personas[actor.persona];
  for (const [instruction, mapping] of Object.entries(adapter.instructions)) {
    const definition = findIdlInstruction(idl, instruction);
    if (!definition || !persona || !sends(persona, mapping.action)) continue;
    const plan = planInstructionResolution(definition, idl);
    let firstSignerSeen = false;
    for (const account of definition.accounts) {
      const filledByActor = actorFillsSignerSeat(account, { firstSignerSeen, declaredByAdapter: accountEntryFor(mapping, account.name) in adapter.accounts });
      if (filledByActor) firstSignerSeen = true;
      if (filledByActor || accountEntryFor(mapping, account.name) !== entry || (plan && !plan.free.includes(account.name))) continue;
      if (!seats.some((seat) => seat.instruction === instruction && seat.slot === account.name)) seats.push({ instruction, slot: account.name });
    }
  }
  return seats.sort((a, b) => compareCodePoints(a.instruction, b.instruction) || compareCodePoints(a.slot, b.slot));
}

/** Whether `persona` can ever choose `action`: a weight or a trigger boost above 0. */
export function sends(persona: PersonaDefinition, action: string): boolean {
  return (persona.action_weights[action] ?? 0) > 0 || (persona.triggers ?? []).some((trigger) => trigger.then === action && trigger.weight_boost > 0);
}

/** The account `entry`'s export gives `actor`, as the recipe names it; undefined when it gives it none. */
function exportedTo(adapter: Adapter, entry: string, actor: string): string | undefined {
  const genesis = adapter.genesis;
  const from = genesis?.exports.find((candidate) => candidate.role === entry)?.from;
  if (!genesis || from === undefined) return undefined;
  const id = /^@([^[.]+)\[\$actor\]/.exec(from)?.[1];
  const source = [...genesis.fixtures, ...genesis.steps].find((candidate) => candidate.id === id);
  if (source && "for_each" in source && source.for_each && !source.for_each.includes(actor)) return undefined;
  return from.replaceAll("$actor", actor);
}

/**
 * Entries an observation reads that one actor's transactions fill with
 * different accounts, whether its bindings give two (Ben takes Ana's offer
 * through `vault` and refunds his own) or one instruction is bound and another
 * takes the export. No one account is the actor's, so the observation is
 * unavailable at every one of its decisions.
 */
export function ambiguouslyBoundObservations(
  adapter: Adapter,
  idl: GenericIdl
): Array<{ role: string; actor: string; accounts: Array<{ instruction: string; account: string }> }> {
  const genesis = adapter.genesis;
  if (!genesis || genesis.bindings.length === 0) return [];
  const roles = new Set(declaredObservationReads(adapter, idl).reads.map((read) => read.account));
  const found: Array<{ role: string; actor: string; accounts: Array<{ instruction: string; account: string }> }> = [];
  for (const role of [...roles].sort(compareCodePoints)) {
    for (const actor of genesis.actors) {
      const accounts = sentSeats(adapter, idl, role, actor).flatMap(({ instruction, bound }) => {
        const account = bound ?? exportedTo(adapter, role, actor.id);
        return account === undefined ? [] : [{ instruction, account }];
      });
      if (new Set(accounts.map((entry) => entry.account)).size > 1) found.push({ role, actor: actor.id, accounts });
    }
  }
  return found;
}

/**
 * Persona triggers whose observation nothing provides: flows.rs never names
 * it, and the generated sim does not read it (`unread`) or reads it but a
 * flows.rs from before `declared_observations` never passes it on
 * (`flows_predates`). Each fails the first flow its persona decides in, so
 * generate says so before any build.
 */
export function unobservedTriggers(
  adapter: Adapter,
  idl: GenericIdl,
  flowsSource: string
): Array<{ persona: string; condition: string; key: string; reason: "unread" | "flows_predates" }> {
  const read = new Set(declaredObservationReads(adapter, idl).reads.map((entry) => entry.name));
  // A comment that names a key or the builder provides nothing.
  const code = flowsSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const passedOn = /\bdeclared_observations\s*\(/.test(code);
  // Only an `.observe("<key>", ..)` call provides a key; a label or message naming it does not.
  const observedByHand = (key: string) => new RegExp(`\\.observe\\(\\s*${escapeRegExp(JSON.stringify(key))}`).test(code);
  const found: Array<{ persona: string; condition: string; key: string; reason: "unread" | "flows_predates" }> = [];
  for (const [persona, definition] of Object.entries(adapter.personas).sort(([a], [b]) => compareCodePoints(a, b))) {
    for (const trigger of definition.triggers ?? []) {
      const key = trigger.if.trim().split(/\s+/)[0]!;
      if (observedByHand(key) || (read.has(key) && passedOn)) continue;
      found.push({ persona, condition: trigger.if, key, reason: read.has(key) ? "flows_predates" : "unread" });
    }
  }
  return found;
}

function renderDeclaredObservations(reads: ObservationRead[]): string {
  const accounts = [...new Map(reads.map((read) => [read.account, read])).entries()];
  const captures = accounts
    .map(([account, { isAgent, seats }]) => {
      const field = rustIdent(account);
      const shared = `sim.accounts.${field}.try_get(${rustStr(account)})`;
      if (seats) {
        const rows = seats.map((row) => `        &[${row.map(({ instruction, slot }) => `(${rustStr(instruction)}, ${rustStr(slot)})`).join(", ")}],`);
        return `    let obs_${field}_seats: [&[(&str, &str)]; ${seats.length}] = [
${rows.join("\n")}
    ];
    let obs_${field}: BTreeMap<String, Option<Pubkey>> = sim
        .agents
        .iter()
        .zip(sim.actors.iter())
        .zip(obs_${field}_seats)
        .enumerate()
        .filter_map(|(${isAgent ? "idx" : "_"}, ((agent, actor), seats))| {
            let export = ${isAgent ? `sim.accounts.${field}.try_agent(idx)` : shared};
            watched_account(&sim.bindings, actor, seats, export).map(|account| (agent.agent_id.clone(), account))
        })
        .collect();`;
      }
      return isAgent
        ? `    let obs_${field}: BTreeMap<String, Pubkey> = sim
        .agents
        .iter()
        .enumerate()
        .filter_map(|(idx, agent)| sim.accounts.${field}.try_agent(idx).map(|account| (agent.agent_id.clone(), account)))
        .collect();`
        : `    let obs_${field} = ${shared};`;
    })
    .join("\n");
  const observes = reads
    .map((read) => {
      const field = `obs_${rustIdent(read.account)}`;
      const address = read.seats ? `${field}.get(&agent.agent_id).copied().flatten()` : read.isAgent ? `${field}.get(&agent.agent_id).copied()` : field;
      // Instructions sent different accounts leave the actor no one account to read.
      const ambiguous = read.seats
        ? `        if ${field}.get(&agent.agent_id) == Some(&None) {
            builder = builder.unavailable(${rustStr(read.name)});
        }
`
        : "";
      const [helper, variant] = read.layout.signed ? ["observed_int", "Int"] : ["observed_uint", "UInt"];
      const absent = read.missingZero
        ? `builder.observe(${rustStr(read.name)}, ObservationValue::${variant}(0))`
        : `builder.unavailable(${rustStr(read.name)})`;
      return `${ambiguous}        if let Some(addr) = ${address} {
            if world.get_account(&addr).is_none() {
                builder = ${absent};
            } else if let Some(value) = ${helper}(world, &addr, ${read.layout.offset}, ${read.layout.width}) {
                builder = builder.observe(${rustStr(read.name)}, ObservationValue::${variant}(value));
            }
        }`;
    })
    .join("\n");
  const closure =
    reads.length === 0
      ? "    move |_world, _agent| ObservationBuilder::new(1)"
      : `    move |world, ${reads.some((read) => read.isAgent || read.seats) ? "agent" : "_agent"}| {
        let mut builder = ObservationBuilder::new(1);
${observes}
        builder
    }`;
  return `/// The observations the adapter reads from accounts (\`[observations.<name>]
/// from = "<role>.<field>"\`), as a builder flows.rs \`observe\` adds its own to.
/// A per-actor role reads the deciding actor's account. A role the recipe binds
/// reads the account that actor's own instructions are sent, and nothing when
/// they are sent different ones. An account that does not exist (closed, or never created) leaves the observation unavailable,
/// so no trigger on it fires, unless the adapter says it reads as 0
/// (\`missing = "zero"\`); one too short for the field is left out, so a
/// trigger on it names the key.
pub fn declared_observations(sim: &Simulation) -> impl Fn(&mut World, &Agent) -> ObservationBuilder + 'static {
${captures ? `${captures}\n` : ""}${closure}
}
${reads.some((read) => read.seats) ? WATCHED_ACCOUNT : ""}
fn observed_uint(world: &World, addr: &Pubkey, offset: usize, width: usize) -> Option<u64> {
    world.read_uint(addr, offset, width).map(|value| u64::try_from(value).unwrap_or(u64::MAX))
}

fn observed_int(world: &World, addr: &Pubkey, offset: usize, width: usize) -> Option<i64> {
    world
        .read_int(addr, offset, width)
        .map(|value| i64::try_from(value).unwrap_or(if value < 0 { i64::MIN } else { i64::MAX }))
}
`;
}

/** The generated half of the sim crate, `src/executor.rs`. See {@link renderFlows}. */
export function renderExecutor(adapter: Adapter, idl: GenericIdl): string {
  const model = analyzeExecutor(adapter, idl);
  if (!model) return renderExecutorStub();
  const bound = new Set(boundEntries(adapter).map((binding) => binding.entry));
  const reads = declaredObservationReads(adapter, idl).reads.map((read) =>
    bound.has(read.account) ? { ...read, seats: adapter.genesis!.actors.map((actor) => sentSeats(adapter, idl, read.account, actor)) } : read
  );
  return assembleExecutor(model, reads);
}

const SENT_ACCOUNT = `
/// The account an instruction is sent in a slot: the one the actor's bindings
/// name, else the export. What is sent and what is observed both come from here.
fn sent_account(
    bindings: &riptide_sim::genesis::Bindings,
    actor: &Pubkey,
    instruction: &str,
    slot: &str,
    export: Option<Pubkey>,
) -> Option<Pubkey> {
    bindings.get(actor, instruction, slot).or(export)
}
`;

const WATCHED_ACCOUNT = `
/// The one account an actor's instructions are sent in \`seats\`, or the export
/// when it sends none of them; \`Some(None)\` when they are sent different ones.
fn watched_account(
    bindings: &riptide_sim::genesis::Bindings,
    actor: &Pubkey,
    seats: &[(&str, &str)],
    export: Option<Pubkey>,
) -> Option<Option<Pubkey>> {
    let mut sent = seats
        .iter()
        .filter_map(|(instruction, slot)| sent_account(bindings, actor, instruction, slot, export));
    let Some(first) = sent.next() else {
        return export.map(Some);
    };
    Some(sent.all(|account| account == first).then_some(first))
}
`;

interface ExecutorModel {
  /** One agent each: a persona, or in a recipe an actor (`agentId`) running one. */
  personas: Array<{ name: string; def: PersonaDefinition; agentId?: string }>;
  /** Built over a [genesis] recipe: its bindings apply, and a missing export is a skip. */
  recipe: boolean;
  /** Each (actor, instruction) a recipe binds, built once at the end of setup. */
  bindingChecks: Array<{ actorIndex: number; actorId: string; instruction: string; buildFn: string }>;
  sharedFields: Map<string, string>;
  agentFields: Map<string, string>;
  usesPersonaArgs: boolean;
  execFns: string[];
  actionArms: Map<string, string>;
  actionOrder: string[];
}

function analyzeExecutor(adapter: Adapter, idl: GenericIdl): ExecutorModel | undefined {
  const personaNames = Object.keys(adapter.personas);
  if (personaNames.length === 0 || Object.keys(adapter.instructions).length === 0) return undefined;

  // Resolve every mapped instruction against the IDL. Skip mappings whose IDL
  // instruction is missing (defensive — the loader normally guarantees these).
  const mapped: MappedInstruction[] = [];
  for (const [ixName, mapping] of Object.entries(adapter.instructions)) {
    const idlInstruction = findIdlInstruction(idl, ixName);
    if (!idlInstruction) continue;
    mapped.push({ ixName, mapping, idl: idlInstruction });
  }
  if (mapped.length === 0) return undefined;

  const recipe = (adapter.genesis?.actors.length ?? 0) > 0;
  const boundSlots = new Map<string, Set<string>>();
  for (const binding of adapter.genesis?.bindings ?? []) {
    const slots = boundSlots.get(binding.instruction) ?? new Set<string>();
    for (const slot of Object.keys(binding.accounts)) slots.add(slot);
    boundSlots.set(binding.instruction, slots);
  }

  // Collect the captured executor fields across every instruction.
  const sharedFields = new Map<string, string>(); // rust ident -> adapter account name
  const agentFields = new Map<string, string>(); // rust ident -> adapter account name
  let usesPersonaArgs = false;

  const execFns: string[] = [];
  const actionArms = new Map<string, string>(); // action string -> exec fn name
  const actionOrder: string[] = [];

  for (const entry of mapped) {
    // The IDL derives PDAs, `has_one` relations and fixed addresses through the
    // generated `resolve`; the executor supplies only the accounts it cannot derive.
    const resolvePlan = planInstructionResolution(entry.idl, idl);
    const bound = boundSlots.get(entry.ixName) ?? new Set<string>();
    const resolution = resolveAccounts(entry, adapter, sharedFields, agentFields, resolvePlan, { recipe, bound });
    if (resolution.usesPersonaArgs) usesPersonaArgs = true;
    const argResult = resolveArgs(entry, idl);
    if (argResult.usesPersonaArgs) usesPersonaArgs = true;

    const fnName = `exec_${rustIdent(entry.ixName)}`;
    const derivedBound = resolvePlan ? [...bound].filter((slot) => !resolvePlan.free.includes(slot)).sort() : [];
    execFns.push(renderExecFn(fnName, entry, resolution.fields, argResult.fields, resolvePlan !== undefined, derivedBound));
    if (!actionArms.has(entry.mapping.action)) {
      actionArms.set(entry.mapping.action, fnName);
      actionOrder.push(entry.mapping.action);
    }
  }

  // A recipe's actors are the population, in recipe order, so sim.agents[i]
  // acts as sim.actors[i]; otherwise one agent per persona, by name.
  const personas = adapter.genesis?.actors.length
    ? adapter.genesis.actors.map((actor) => ({ name: actor.persona, def: adapter.personas[actor.persona]!, agentId: actor.id }))
    : personaNames.sort().map((name) => ({ name, def: adapter.personas[name]! }));
  const actorIndex = new Map((adapter.genesis?.actors ?? []).map((actor, index) => [actor.id, index]));
  const bindingChecks = (adapter.genesis?.bindings ?? [])
    .filter((binding) => mapped.some((entry) => entry.ixName === binding.instruction) && actorIndex.has(binding.actor))
    .map((binding) => ({
      actorIndex: actorIndex.get(binding.actor)!,
      actorId: binding.actor,
      instruction: binding.instruction,
      buildFn: `build_${rustIdent(binding.instruction)}`
    }));
  return { personas, recipe, bindingChecks, sharedFields, agentFields, usesPersonaArgs, execFns, actionArms, actionOrder };
}

export function renderFlowsStub(): string {
  return `use crate::Simulation;

pub fn init(_sim: &mut Simulation) -> riptide_sim::anyhow::Result<()> {
    Ok(())
}

pub fn guided_flow(_sim: &mut Simulation) -> riptide_sim::anyhow::Result<()> {
    Ok(())
}
`;
}

function renderExecutorStub(): string {
  return `${EXECUTOR_HEADER}
// The adapter maps no instruction to a persona action yet, so there is nothing
// to execute. Map one under [instructions] and declare a persona, then rerun
// \`riptide sim generate\`.
`;
}

const EXECUTOR_HEADER = `// @generated by riptide sim generate from the adapter. Do not edit by hand:
// every generate rewrites this file, so adapter changes to personas and
// instruction mappings always reach the sim. Author setup and flows in flows.rs.`;

interface MappedInstruction {
  ixName: string;
  mapping: InstructionMapping;
  idl: GenericInstruction;
}

interface AccountField {
  field: string; // rust ident for the IDL account name
  expr: string; // rust expression producing the AccountMeta
  pubkey: string; // rust expression producing the account's Pubkey
  todo?: string;
}

interface ArgField {
  field: string; // rust ident for the IDL arg name
  expr: string; // rust expression producing the typed value
}

function resolveAccounts(
  entry: MappedInstruction,
  adapter: Adapter,
  sharedFields: Map<string, string>,
  agentFields: Map<string, string>,
  resolvePlan: ResolvePlan | undefined,
  options: { recipe: boolean; bound: Set<string> } = { recipe: false, bound: new Set() }
): { fields: AccountField[]; usesPersonaArgs: boolean } {
  const fields: AccountField[] = [];
  let signerSeen = false;
  // With a resolve plan only the free accounts are the executor's to supply.
  // Signers are always free, so the first signer is still the actor.
  const free = resolvePlan ? new Set(resolvePlan.free) : undefined;
  for (const account of entry.idl.accounts) {
    if (free && !free.has(account.name)) continue;
    const field = rustIdent(account.name);
    const writable = account.writable === true;
    const resolved = resolveOneAccount(
      account,
      accountEntryFor(entry.mapping, account.name),
      adapter,
      signerSeen,
      sharedFields,
      agentFields,
      options.recipe ? entry.ixName : undefined
    );
    if (resolved.consumedSigner) signerSeen = true;
    // A recipe binding for this actor wins over the export.
    const pubkey =
      options.bound.has(account.name) && !resolved.consumedSigner
        ? `sent_account(&self.bindings, actor, ${rustStr(entry.ixName)}, ${rustStr(account.name)}, ${resolved.exported ?? `Some(${resolved.pubkey})`})
                    .ok_or_else(|| ${unassignedError(entry.ixName, account.name)})?`
        : resolved.pubkey;
    fields.push({
      field,
      expr: `meta(${pubkey}, ${rustBool(account.signer === true && resolved.consumedSigner)}, ${rustBool(writable)})`,
      pubkey,
      todo: resolved.todo
    });
  }
  return { fields, usesPersonaArgs: false };
}

/** Skips the action, naming the account the recipe gave this actor no way to. */
function unassignedError(instruction: string, slot: string): string {
  return `riptide_sim::AccountUnassigned::error(${rustStr(instruction)}, ${rustStr(slot)})`;
}

function resolveOneAccount(
  account: GenericInstructionAccount,
  /** The `[accounts]` entry the mapping fills this slot from. */
  name: string,
  adapter: Adapter,
  signerSeen: boolean,
  sharedFields: Map<string, string>,
  agentFields: Map<string, string>,
  /** Set in a recipe crate: an account the recipe gave this actor no way to is a skip naming it. */
  recipeInstruction?: string
): { pubkey: string; consumedSigner: boolean; todo?: string; /** The export as an `Option`, for a recipe's bindings to win over. */ exported?: string } {
  // (1) a signer seat the actor fills -> the on-chain actor (the persona's signer).
  if (actorFillsSignerSeat(account, { firstSignerSeen: signerSeen, declaredByAdapter: name in adapter.accounts })) {
    return { pubkey: "*actor", consumedSigner: true };
  }

  const definition: AccountDefinition | undefined = adapter.accounts[name];
  const ident = rustIdent(name);

  if (definition) {
    // (2) adapter account with a fixed address / well-known alias.
    if (definition.address) {
      return {
        pubkey: `${pubkeyExpr(definition.address)}`,
        consumedSigner: false
      };
    }
    // (3) per-agent account -> the actor's keyed entry.
    const unassigned =
      recipeInstruction !== undefined
        ? unassignedError(recipeInstruction, account.name)
        : undefined;
    if (definition.kind === "agent") {
      agentFields.set(ident, name);
      return {
        pubkey: unassigned
          ? `*self.${ident}.get(actor).ok_or_else(|| ${unassigned})?`
          : `*self.${ident}.get(actor).ok_or_else(|| anyhow!("GeneratedExecutor: agent account \`${name}\` missing for actor {actor}"))?`,
        exported: `self.${ident}.get(actor).copied()`,
        consumedSigner: false
      };
    }
    // (4) shared account -> captured from sim.accounts.
    sharedFields.set(ident, name);
    return { pubkey: unassigned ? `self.${ident}.ok_or_else(|| ${unassigned})?` : `self.${ident}`, exported: `self.${ident}`, consumedSigner: false };
  }

  // (5) account with a fixed IDL address (program ids / sysvars).
  if (account.address) {
    return {
      pubkey: `${pubkeyExpr(account.address)}`,
      consumedSigner: false
    };
  }

  // (6) well-known program / sysvar alias by account name.
  const wellKnown = wellKnownPubkey(account.name);
  if (wellKnown) {
    return {
      pubkey: `${pubkeyLiteral(wellKnown)}`,
      consumedSigner: false
    };
  }

  // (7) an optional account the mapping leaves out, which Anchor spells as the program id.
  if (account.leftOut) return { pubkey: "self.program_id", consumedSigner: false };

  // (8) unresolved — emit a default with a TODO so the crate still compiles.
  return {
    pubkey: `Pubkey::default()`,
    consumedSigner: false,
    todo: `TODO(account): \`${account.name}\` is not declared under [accounts], not a signer seat, and not a well-known program/sysvar — declare it under [accounts] in the adapter and rerun \`riptide sim generate\`.`
  };
}

function resolveArgs(entry: MappedInstruction, idl: GenericIdl): { fields: ArgField[]; usesPersonaArgs: boolean } {
  let usesPersonaArgs = false;
  const args: Record<string, ArgLiteral> = entry.mapping.args ?? {};
  // A struct is built field by field; each value is bound by its path.
  const valueExpr = (type: GenericTypeRef, path: string): string => {
    const fields = structFields(type, idl);
    if (fields) {
      const inits = fields.map((field) => `${rustIdent(field.name)}: ${valueExpr(field.type, `${path}.${field.name}`)}`);
      return `crate::types::${rustTypeName(definedTypeOf(idl, type)!.name)} { ${inits.join(", ")} }`;
    }
    const ty = argRustType(type);
    // Persona-sized runtime amount.
    if (entry.mapping.amount === path) return `amount as ${ty}`;
    // Unbound IDL arg — emit a typed default so the data struct still builds.
    if (!Object.prototype.hasOwnProperty.call(args, path)) return isScalarArg(type) ? defaultArgExpr(ty) : "Default::default()";
    const value = args[path]!;
    const choice = choiceExpr(value, type, idl);
    if (choice !== undefined) return choice;
    const resolved = argLiteralExpr(value, ty);
    if (resolved.usesPersonaArgs) usesPersonaArgs = true;
    return resolved.expr;
  };
  const fields = entry.idl.args.map((arg) => ({ field: rustIdent(arg.name), expr: valueExpr(arg.type, arg.name) }));
  return { fields, usesPersonaArgs };
}

/** An enum's fieldless variants by name, or `"none"` for an option: the values of a non-scalar arg an adapter can write. */
function choiceExpr(value: ArgLiteral, type: GenericTypeRef, idl: GenericIdl): string | undefined {
  if (typeof type === "object" && "option" in type) return value === NO_VALUE ? "None" : undefined;
  const defined = definedTypeOf(idl, type);
  const variant = unitVariants(type, idl)?.find((name) => name === value);
  return defined && variant ? `crate::types::${rustTypeName(defined.name)}::${rustTypeName(variant)}` : undefined;
}

const NO_VALUE = "none";

function unitVariants(type: GenericTypeRef, idl: GenericIdl): string[] | undefined {
  const defined = definedTypeOf(idl, type);
  if (defined?.type.kind !== "enum") return undefined;
  return defined.type.variants.filter((variant) => variant.fields.length === 0).map((variant) => variant.name);
}

/** A type an adapter writes as an integer, a bool or an address. */
function isScalarArg(type: GenericTypeRef): boolean {
  return typeof type === "string";
}

function argLiteralExpr(value: ArgLiteral, ty: string): { expr: string; usesPersonaArgs: boolean } {
  if (typeof value === "string") {
    if (value.startsWith("@persona.")) {
      const key = value.slice("@persona.".length);
      return { expr: personaArgExpr(key, ty), usesPersonaArgs: true };
    }
    // A decimal string for an integer argument is its exact value; any other
    // bare string literal is a base58 pubkey.
    if (isNumericRustType(ty) && DECIMAL.test(value)) {
      return { expr: `${BigInt(value)}_${ty}`, usesPersonaArgs: false };
    }
    return { expr: pubkeyExpr(value), usesPersonaArgs: false };
  }
  // Typed literals (`0_u64`, `1_u8`), not casts: clippy rejects a cast literal.
  if (typeof value === "boolean") {
    if (ty === "bool") return { expr: value ? "true" : "false", usesPersonaArgs: false };
    if (isNumericRustType(ty)) return { expr: `${value ? 1 : 0}_${ty}`, usesPersonaArgs: false };
    return { expr: `(${value ? "true" : "false"} as ${ty})`, usesPersonaArgs: false };
  }
  // number
  if (ty === "bool") return { expr: value !== 0 ? "true" : "false", usesPersonaArgs: false };
  if (isNumericRustType(ty)) return { expr: `${BigInt(value)}_${ty}`, usesPersonaArgs: false };
  return { expr: `(${value} as ${ty})`, usesPersonaArgs: false };
}

function personaArgExpr(key: string, ty: string): string {
  const k = rustStr(key);
  if (ty === "bool") return `self.persona_bool(actor, ${k})`;
  if (ty === "Pubkey") return `self.persona_pubkey(actor, ${k})`;
  if (isNumericRustType(ty)) return `self.persona_int(actor, ${k}) as ${ty}`;
  // Non-primitive target: best-effort default.
  return `Default::default()`;
}

function defaultArgExpr(ty: string): string {
  if (ty === "bool") return "false";
  if (ty === "Pubkey") return "Pubkey::default()";
  if (ty === "String") return "String::new()";
  if (ty.startsWith("Vec<")) return "Vec::new()";
  if (ty.startsWith("Option<")) return "None";
  if (isNumericRustType(ty)) return `0 as ${ty}`;
  return "Default::default()";
}

function renderExecFn(
  fnName: string,
  entry: MappedInstruction,
  accountFields: AccountField[],
  argFields: ArgField[],
  resolved: boolean,
  derivedBound: string[] = []
): string {
  const pascal = pascalCase(entry.idl.name);
  const builderFn = rustIdent(entry.idl.name);
  const accountsLines = accountFields
    .map((f) => {
      const todo = f.todo ? `                // ${f.todo}\n` : "";
      return `${todo}                ${f.field}: ${resolved ? f.pubkey : f.expr},`;
    })
    .join("\n");
  // `resolve` derives the rest from the IDL's seeds, relations and addresses.
  const accountsCall = resolved
    ? `.resolve(world, crate::types::${pascal}Free {
${accountsLines || "                // (every account is derived from the IDL)"}
            })?`
    : `.accounts(crate::types::${pascal}InstructionAccounts {
${accountsLines}
            })`;
  const argsLines = argFields.map((f) => `                ${f.field}: ${f.expr},`).join("\n");
  const label = rustStr(entry.mapping.action);
  const required = entry.mapping.requires ?? [];
  // A required account that does not exist makes the action a skip naming it.
  const requireLines = required
    .map(
      (slot) =>
        `        riptide_sim::require_account(world, &builder.resolved_accounts()?.${rustIdent(slot)}.pubkey, ${rustStr(entry.idl.name)}, ${rustStr(slot)})?;`
    )
    .join("\n");
  // A bound account the IDL also derives must be the one it derives.
  const boundChecks = derivedBound
    .map(
      (slot) =>
        `        self.bindings.check_derived(actor, ${rustStr(entry.ixName)}, ${rustStr(slot)}, &builder.resolved_accounts()?.${rustIdent(slot)}.pubkey)?;`
    )
    .join("\n");
  const checks = [requireLines, boundChecks].filter((block) => block.length > 0).join("\n");
  const build = checks.length
    ? `        let builder = crate::types::${builderFn}(self.program_id)
            .args(crate::types::${pascal}InstructionData {
${argsLines || "                // (this instruction declares no args)"}
            })
            ${accountsCall};
${checks}
        let instruction = builder.instruction();`
    : `        let instruction = crate::types::${builderFn}(self.program_id)
            .args(crate::types::${pascal}InstructionData {
${argsLines || "                // (this instruction declares no args)"}
            })
            ${accountsCall}
            .instruction();`;
  const buildFn = fnName.replace(/^exec_/, "build_");
  return `    /// \`${entry.ixName}\` for \`actor\`, every account resolved and checked, not sent.
    fn ${buildFn}(
        &self,
        world: &World,
        actor: &Pubkey,
        amount: f64,
    ) -> Result<riptide_sim::solana_sdk::instruction::Instruction> {
        let _ = amount;
${build}
        Ok(instruction)
    }

    fn ${fnName}(
        &mut self,
        world: &mut World,
        actor: &Pubkey,
        amount: f64,
    ) -> Result<TxOutcome> {
        let instruction = self.${buildFn}(world, actor, amount)?;
        world
            .transaction()
            .instruction(instruction)
            .signer(*actor)
            .label(${label})
            .record_outcome()
            .send()
    }`;
}

function assembleExecutor(input: ExecutorModel, observationReads: ObservationRead[]): string {
  const structSharedFields = [...input.sharedFields.keys()]
    .map((ident) => `    ${ident}: ${input.recipe ? "Option<Pubkey>" : "Pubkey"},`)
    .concat(input.recipe ? ["    bindings: riptide_sim::genesis::Bindings,"] : [])
    .join("\n");
  const structAgentFields = [...input.agentFields.keys()]
    .map((ident) => `    ${ident}: BTreeMap<Pubkey, Pubkey>,`)
    .join("\n");

  const agentMapBuild = [...input.agentFields.keys()]
    .map(
      (ident) => `        let mut ${ident}: BTreeMap<Pubkey, Pubkey> = BTreeMap::new();
        for (idx, actor) in sim.actors.iter().enumerate() {
            ${
              input.recipe
                ? `if let Some(account) = sim.accounts.${ident}.try_agent(idx) {
                ${ident}.insert(*actor, account);
            }`
                : `${ident}.insert(*actor, sim.accounts.${ident}.agent(idx));`
            }
        }`
    )
    .join("\n");

  const fromSimAssign = [
    "            program_id: sim.world.program_id(),",
    "            action_space: action_space(),",
    input.usesPersonaArgs ? "            persona_args," : null,
    ...[...input.sharedFields.entries()].map(([ident, name]) =>
      input.recipe
        ? `            ${ident}: sim.accounts.${ident}.try_get(${rustStr(name)}),`
        : `            ${ident}: sim.accounts.${ident}.get(${rustStr(name)}),`
    ),
    input.recipe ? "            bindings: sim.bindings.clone()," : null,
    ...[...input.agentFields.keys()].map((ident) => `            ${ident},`)
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  const personaArgsBuild = input.usesPersonaArgs
    ? `        let mut persona_args: BTreeMap<Pubkey, BTreeMap<String, ArgLiteral>> = BTreeMap::new();
        for (idx, actor) in sim.actors.iter().enumerate() {
            if let Some(agent) = sim.agents.get(idx) {
                persona_args.insert(*actor, agent.policy.persona_args.clone());
            }
        }
`
    : "";

  const personaArgsField = input.usesPersonaArgs
    ? "    persona_args: BTreeMap<Pubkey, BTreeMap<String, ArgLiteral>>,\n"
    : "";
  const personaArgHelper = input.usesPersonaArgs
    ? `
    fn persona_arg(&self, actor: &Pubkey, key: &str) -> Option<&ArgLiteral> {
        self.persona_args.get(actor).and_then(|args| args.get(key))
    }

    /// The persona's \`persona_args\` value for \`key\` as a bool; false when unset.
    fn persona_bool(&self, actor: &Pubkey, key: &str) -> bool {
        match self.persona_arg(actor, key) {
            Some(ArgLiteral::Bool(b)) => *b,
            Some(ArgLiteral::Int(v)) => *v != 0,
            _ => false,
        }
    }

    /// The persona's \`persona_args\` value for \`key\` as an integer; 0 when unset.
    fn persona_int(&self, actor: &Pubkey, key: &str) -> i64 {
        match self.persona_arg(actor, key) {
            Some(ArgLiteral::Int(v)) => *v,
            Some(ArgLiteral::Bool(b)) => i64::from(*b),
            _ => 0,
        }
    }

    /// The persona's \`persona_args\` value for \`key\` as an address; the
    /// default address when unset or not base58.
    fn persona_pubkey(&self, actor: &Pubkey, key: &str) -> Pubkey {
        match self.persona_arg(actor, key) {
            Some(ArgLiteral::String(s)) => Pubkey::from_str(s).unwrap_or_default(),
            _ => Pubkey::default(),
        }
    }
`
    : "";

  const actionSpace = input.actionOrder
    .map((action) => `        RuntimeAction::Custom(${rustStr(action)}.to_string()),`)
    .join("\n");

  const executeArms = [...input.actionArms.entries()]
    .map(([action, fn]) => `            ${rustStr(action)} => self.${fn}(world, actor, amount),`)
    .join("\n");

  const agentPushes = input.personas.map(renderAgentPush).join("\n");

  // `ArgLiteral` is only referenced when a persona declares `persona_args` (in
  // `build_agents`) or an instruction binds a `@persona.*` arg (in `execute`).
  const usesArgLiteral =
    input.usesPersonaArgs ||
    input.personas.some((p) => Object.keys(p.def.persona_args ?? {}).length > 0);
  const usesTriggers = input.personas.some((p) => (p.def.triggers ?? []).length > 0);
  const kernelTypes = [
    usesArgLiteral ? "ArgLiteral" : null,
    usesTriggers ? "ComparisonOp" : null,
    observationReads.length > 0 ? "ObservationValue" : null,
    "Policy",
    "PositionSizing",
    "PositionSizingStrategy",
    usesTriggers ? "Trigger" : null,
    usesTriggers ? "TriggerCondition" : null,
    usesTriggers ? "TriggerValue" : null
  ].filter((name): name is string => name !== null);
  const kernelTypesImport = `use riptide_sim::kernel::types::{${kernelTypes.join(", ")}};`;

  const body = `fn meta(pubkey: Pubkey, is_signer: bool, is_writable: bool) -> AccountMeta {
    AccountMeta {
        pubkey,
        is_signer,
        is_writable,
    }
}

/// One [\`Agent\`] per declared persona, sized by its \`[personas.<name>].amount\`.
pub fn build_agents() -> Vec<Agent> {
    vec![
${agentPushes}
    ]
}

/// The persona decision runtime, seeded from the iteration's seed: each seed
/// draws its own persona choices, and a replay of the seed draws the same.
pub fn build_runtime(world: &World) -> AgentRuntime {
    AgentRuntime::for_iteration(world.seed())
}

/// The action space personas choose among: one \`Custom\` per mapped
/// \`[[instructions]]\` action. The brain always also considers \`NoOp\`.
fn action_space() -> Vec<RuntimeAction> {
    vec![
${actionSpace}
    ]
}

/// The observation a persona decides on when flows.rs adds none: the declared
/// personas drive no observation-compare triggers.
pub fn minimal_observation(_world: &mut World, _agent: &Agent) -> AgentObservation {
    ObservationBuilder::new(1).build()
}

${renderDeclaredObservations(observationReads)}
/// Generated action sink: turns a chosen [\`RuntimeAction\`] into a real
/// transaction against the program via the generated instruction builders.
struct GeneratedExecutor {
    program_id: Pubkey,
    action_space: Vec<RuntimeAction>,
${personaArgsField}${structSharedFields}
${structAgentFields}
}

impl GeneratedExecutor {
    fn from_sim(sim: &Simulation) -> Self {
${agentMapBuild}
${personaArgsBuild}        Self {
${fromSimAssign}
        }
    }
${personaArgHelper}
${input.execFns.join("\n\n")}
}

impl ActionExecutor for GeneratedExecutor {
    fn action_space(&self) -> &[RuntimeAction] {
        &self.action_space
    }

    fn execute(
        &mut self,
        world: &mut World,
        actor: &Pubkey,
        action: &RuntimeAction,
        amount: f64,
    ) -> Result<TxOutcome> {
        match action.as_str() {
${executeArms}
            other => bail!("GeneratedExecutor: unmapped action \`{other}\`"),
        }
    }
}

/// One persona step: each agent observes, decides and executes its chosen
/// action as a real transaction. A no-op until \`init\` creates the actors.
pub fn drive_personas(
    sim: &mut Simulation,
    observe: impl Fn(&mut World, &Agent) -> AgentObservation,
) -> Result<()> {
    if sim.actors.is_empty() {
        // The init seam has not been authored yet — nothing to drive.
        return Ok(());
    }
    if sim.actors.len() != sim.agents.len() {
        bail!(
            "drive_personas: {} actors for {} agents; init must create one actor per agent",
            sim.actors.len(),
            sim.agents.len()
        );
    }
    let mut executor = GeneratedExecutor::from_sim(sim);
    let actors = sim.actors.clone();
    step_personas(
        &mut sim.world,
        &mut sim.runtime,
        &mut sim.agents,
        &actors,
        observe,
        &mut executor,
    )?;
    Ok(())
}
${renderBindingChecks(input)}`;

  // `FromStr` is only reachable through a rendered pubkey literal (a well-known
  // program, an adapter address, a `@persona.*` pubkey arg, or a PDA seed). An
  // unconditional import trips `unused_imports` on adapters that have none.
  const fromStrImport = body.includes("Pubkey::from_str(") ? "use std::str::FromStr;\n" : "";
  // `anyhow!` is used only by per-agent account lookups the IDL cannot derive.
  const anyhowImport = body.includes("anyhow!(") ? "anyhow, bail, Result" : "bail, Result";

  const sentAccount = body.includes("sent_account(") ? SENT_ACCOUNT : "";

  return `${EXECUTOR_HEADER}
#![allow(dead_code, clippy::too_many_lines)]

use std::collections::BTreeMap;
${fromStrImport}
use riptide_sim::anyhow::{${anyhowImport}};
use riptide_sim::kernel::persona::{Agent, AgentObservation, AgentRuntime, RuntimeAction};
${kernelTypesImport}
use riptide_sim::solana_sdk::instruction::AccountMeta;
use riptide_sim::solana_sdk::pubkey::Pubkey;
use riptide_sim::{step_personas, ActionExecutor, ObservationBuilder, TxOutcome, World};

use crate::Simulation;

${body}${sentAccount}`;
}

/**
 * In a recipe crate with bindings: builds each bound (actor, instruction) once
 * after setup, without sending, so a binding that contradicts what the program
 * derives fails setup (\`sim_setup_failed\`) instead of reading like a finding
 * at the first action. An account the actor was never given is the action's
 * skip, not a setup failure.
 */
function renderBindingChecks(input: ExecutorModel): string {
  if (!input.recipe) return "";
  const checks = input.bindingChecks
    .map(
      (check) => `    check(
        executor.${check.buildFn}(&sim.world, &sim.actors[${check.actorIndex}], 0.0),
        ${rustStr(check.actorId)},
        ${rustStr(check.instruction)},
    )?;`
    )
    .join("\n");
  return `
/// Builds every (actor, instruction) the recipe binds once, after setup, without
/// sending: a binding the program's derivation contradicts fails setup here.
pub fn check_bindings(sim: &Simulation) -> Result<()> {
    let executor = GeneratedExecutor::from_sim(sim);
    let check = |built: Result<riptide_sim::solana_sdk::instruction::Instruction>, actor: &str, instruction: &str| -> Result<()> {
        match built {
            Ok(_) => Ok(()),
            Err(err) if err.downcast_ref::<riptide_sim::AccountUnassigned>().is_some() => Ok(()),
            Err(err) => Err(anyhow!("genesis binding for \`{actor}\` {instruction}: {err:#}")),
        }
    };
${checks || "    let _ = (&executor, check);"}
    Ok(())
}
`;
}

function assembleFlows(input: ExecutorModel, genesis: GenesisPlan): string {
  const derived = genesis.kind === "derived";
  const initBody = derived
    ? renderDerivedInit(genesis.accounts)
    : renderGuidedInitSkeleton(input.sharedFields, input.agentFields);
  const genesisHelpers = derived ? renderGenesisHelpers() : "";
  const headerNote = derived
    ? `// \`init\` carries a DERIVED tick-0 genesis: one funded signer per persona agent
// and every reached \`[accounts]\` entry allocated at its declared \`space\`. It is
// built from adapter facts alone — a baseline starting state, not a model of the
// protocol's real launch conditions. See \`setup-gaps.json\` (\`genesis:
// "derived"\`).`
    : `// \`init\` is a HAND-AUTHORED seam (see the TODO(setup) markers): the tick-0
// genesis for this adapter is not derivable from declared facts, and codegen
// will not invent it. \`setup-gaps.json\` names each unresolved seam.`;

  const genesisImports = derived
    ? `use riptide_sim::solana_account::Account;
use riptide_sim::solana_sdk::pubkey::Pubkey;
use riptide_sim::solana_sdk::rent::Rent;
use riptide_sim::solana_sdk::signature::Keypair;
`
    : "";

  const body = `${genesisHelpers}${initBody}

${OBSERVE_FN}

/// One flow: the persona roster observes, decides and executes once. Advance
/// the clock, move an oracle or run an adversary here.
pub fn guided_flow(sim: &mut Simulation) -> Result<()> {
    let declared = declared_observations(sim);
    drive_personas(sim, move |world, agent| {
        let builder = declared(world, agent);
        observe(world, agent, builder)
    })
}
`;
  const fromStrImport = body.includes("Pubkey::from_str(") ? "use std::str::FromStr;\n" : "";

  return `// Persona-driven flows: the tick-0 setup and what happens each flow.
//
${headerNote}
//
// This file is yours: \`riptide sim generate\` writes it once and never again.
// The personas, action space and instruction executor are generated into
// executor.rs from the adapter on every generate.
#![allow(dead_code, clippy::too_many_lines)]

${fromStrImport}use riptide_sim::anyhow::Result;
use riptide_sim::kernel::persona::{Agent, AgentObservation};
${genesisImports}use riptide_sim::{ObservationBuilder, World};

use crate::executor::{build_agents, build_runtime, declared_observations, drive_personas};
use crate::Simulation;

${body}`;
}

/** The `[accounts]` roles the generated executor reads, shared and per agent. */
export function executorAccountRoles(adapter: Adapter, idl: GenericIdl): { shared: string[]; agent: string[] } {
  const model = analyzeExecutor(adapter, idl);
  return model
    ? { shared: [...model.sharedFields.values()].sort(), agent: [...model.agentFields.values()].sort() }
    : { shared: [], agent: [] };
}

function renderAgentPush(persona: { name: string; def: PersonaDefinition; agentId?: string }): string {
  const def = persona.def;
  const label = def.label ?? persona.name;
  const weights = Object.entries(def.action_weights);
  const weightsExpr =
    weights.length === 0
      ? "BTreeMap::new()"
      : `BTreeMap::from([${weights
          .map(([action, weight]) => `(${rustStr(action)}.to_string(), ${rustFloat(weight)})`)
          .join(", ")}])`;
  const personaArgs = Object.entries(def.persona_args ?? {});
  const personaArgsExpr =
    personaArgs.length === 0
      ? "BTreeMap::new()"
      : `BTreeMap::from([${personaArgs
          .map(([key, value]) => `(${rustStr(key)}.to_string(), ${argLiteralValue(value)})`)
          .join(", ")}])`;
  const triggers = def.triggers ?? [];
  const triggersExpr =
    triggers.length === 0
      ? "Vec::new()"
      : `vec![\n${triggers.map(renderTrigger).join("\n")}\n                ]`;
  const agentId = persona.agentId ?? persona.name;
  return `        // ${persona.agentId ? `actor: ${persona.agentId}, persona: ${persona.name}` : `persona: ${persona.name}`}
        Agent::new(
            ${rustStr(agentId)},
            Policy {
                persona_id: ${rustStr(persona.name)}.to_string(),
                persona_label: ${rustStr(label)}.to_string(),
                action_rate_multiplier: ${rustFloat(def.action_rate_multiplier)},
                risk_tolerance: 0.5,
                action_weights: ${weightsExpr},
                triggers: ${triggersExpr},
                position_sizing: PositionSizing {
                    strategy: PositionSizingStrategy::Fixed,
                    params: BTreeMap::from([("amount".to_string(), ${rustFloat(def.amount)})]),
                },
                max_exposure: 1.0,
                persona_args: ${personaArgsExpr},
            },
            ${rustFloat(def.amount)},
        ),`;
}

const TRIGGER_OPS: Record<string, string> = { "<": "Lt", ">": "Gt", "==": "Eq" };

/**
 * One adapter trigger, `if = "<observation> <op> <constant>"`, as the runtime
 * `ObservationCompare` trigger that boosts `then` by `weight_boost` while it
 * holds. The adapter validator has already checked the condition's shape.
 */
function renderTrigger(trigger: { if: string; then: string; weight_boost: number }): string {
  const [key, op, constant] = trigger.if.trim().split(/\s+/) as [string, string, string];
  return `                    Trigger {
                        condition: TriggerCondition::ObservationCompare {
                            key: ${rustStr(key)}.to_string(),
                            op: ComparisonOp::${TRIGGER_OPS[op]},
                            value: ${triggerValue(constant)},
                        },
                        response: ${rustStr(trigger.then)}.to_string(),
                        severity: 1,
                        cooldown_ticks: 0,
                        weight_boost: Some(${rustFloat(trigger.weight_boost)}),
                    },`;
}

function triggerValue(constant: string): string {
  if (constant === "true" || constant === "false") return `TriggerValue::Bool(${constant})`;
  if (/^-\d+$/.test(constant)) return `TriggerValue::Int(${constant})`;
  if (/^\d+$/.test(constant)) return `TriggerValue::UInt(${constant})`;
  return `TriggerValue::String(${rustStr(constant)}.to_string())`;
}

function argLiteralValue(value: ArgLiteral): string {
  if (typeof value === "string") return `ArgLiteral::String(${rustStr(value)}.to_string())`;
  if (typeof value === "boolean") return `ArgLiteral::Bool(${value ? "true" : "false"})`;
  return `ArgLiteral::Int(${value})`;
}

/**
 * The genesis seam when classification found gaps: unchanged from the historical
 * skeleton, plus a pointer at the machine-readable report. `sim.actors` stays
 * empty so `guided_flow` is a clean no-op rather than a run against invented
 * state.
 */
function renderGuidedInitSkeleton(
  sharedFields: Map<string, string>,
  agentFields: Map<string, string>
): string {
  return `/// HAND-AUTHORED SEAM — the tick-0 on-chain state.
///
/// The genesis for this adapter is not derivable from declared facts;
/// \`setup-gaps.json\` names every unresolved seam and \`/riptide-assess\` is the
/// agent-tier entry point. Until the seam is authored \`sim.actors\` stays empty
/// and \`guided_flow\` is a clean no-op.
pub fn init(sim: &mut Simulation) -> Result<()> {
    sim.agents = build_agents();
    sim.runtime = build_runtime(&sim.world);

    // TODO(setup): create one on-chain actor (the signer) per persona agent and
    // its per-agent accounts, e.g.:
    //
    //     use riptide_sim::solana_sdk::signature::Keypair;
    //     for idx in 0..sim.agents.len() {
    //         let actor = sim.world.register_keypair(Keypair::new());
    //         sim.world.airdrop(&actor, 1_000_000_000)?;
    //         sim.actors.push(actor);
${renderAgentAccountTodos(agentFields)}    //     }
    //
${renderAccountSetupTodos(sharedFields, agentFields)}    let _ = sim;
    Ok(())
}`;
}

function renderAccountSetupTodos(
  sharedFields: Map<string, string>,
  agentFields: Map<string, string>
): string {
  const lines: string[] = [
    "    // TODO(setup): create the [accounts] declared by the adapter so the",
    "    // executor and invariants can resolve them. Shared accounts are looked",
    "    // up by name; per-agent accounts are keyed via `.insert_agent(idx, pk)`.",
    "    //"
  ];
  for (const [ident, name] of sharedFields.entries()) {
    lines.push(`    //   shared: sim.accounts.${ident}.insert(${rustStr(name)}, <pubkey>);`);
  }
  for (const [ident, name] of agentFields.entries()) {
    lines.push(
      `    //   agent:  sim.accounts.${ident}.insert_agent(idx, <pubkey>); // ${name}`
    );
  }
  return lines.join("\n") + "\n";
}

function renderAgentAccountTodos(agentFields: Map<string, string>): string {
  if (agentFields.size === 0) return "";
  const lines = [...agentFields.entries()].map(
    ([ident, name]) =>
      `    //         // sim.accounts.${ident}.insert_agent(idx, <pubkey>); // ${name}`
  );
  return lines.join("\n") + "\n";
}

/** Namespace byte string for every synthetic genesis address and actor seed. */
const GENESIS_NAMESPACE = "riptide-genesis";

/**
 * Shared helpers for a derived genesis. Kept as free functions so the emitted
 * `init` reads as a list of declared allocations rather than inline plumbing.
 */
function renderGenesisHelpers(): string {
  return `/// Lamports airdropped to each persona actor at genesis.
const GENESIS_ACTOR_LAMPORTS: u64 = 1_000_000_000;

/// Namespace for every address this genesis derives itself.
const GENESIS_NAMESPACE: &[u8] = b${rustStr(GENESIS_NAMESPACE)};

/// The deterministic actor keypair for agent \`idx\`.
///
/// Genesis identities deliberately do not depend on the run seed: the seed varies
/// persona *decisions*, and a seed-dependent roster would move every address
/// derived from \`signer:agent\` between otherwise comparable runs.
fn genesis_actor_keypair(idx: usize) -> Keypair {
    let mut seed = [7u8; 32];
    seed[..8].copy_from_slice(&(idx as u64).to_le_bytes());
    Keypair::new_from_array(seed)
}

/// Allocate one \`[accounts]\` entry: program-owned, zero-initialized, at the
/// declared \`space\`.
///
/// This is the tick-0 shape the adapter declares, not a replay of the program's
/// own initializer. Accounts a program initializes itself (Anchor-discriminated
/// state, program-constrained addresses the adapter does not declare) are
/// reported as genesis gaps instead of being faked here.
fn genesis_allocate(world: &mut World, address: Pubkey, owner: Pubkey, space: usize) -> Result<()> {
    world.set_account(
        address,
        Account {
            lamports: Rent::default().minimum_balance(space),
            data: vec![0u8; space],
            owner,
            executable: false,
            rent_epoch: 0,
        },
    )
}

`;
}

/** The fully wired `init` for a derivable genesis. */
function renderDerivedInit(steps: GenesisAccountStep[]): string {
  const shared = steps.filter((step) => !step.perAgent);
  const perAgent = steps.filter((step) => step.perAgent);
  const usesAdmin = steps.some(
    (step) =>
      step.address.form === "pda" && step.address.seeds.some((seed) => seed.form === "adminSigner")
  );

  const sharedBlocks = shared.map((step) => renderSharedAccountBlock(step)).join("\n");
  const perAgentBlocks = perAgent.map((step) => renderAgentAccountBlock(step)).join("\n");
  // `actor` is only bound when a seed needs it; an unconditional binding trips
  // `unused_variables` on adapters whose per-agent accounts are index-keyed.
  const usesActor = perAgent.some(
    (step) =>
      step.address.form === "pda" && step.address.seeds.some((seed) => seed.form === "agentSigner")
  );
  const perAgentLoop =
    perAgent.length === 0
      ? ""
      : `
    for idx in 0..sim.actors.len() {
${usesActor ? "        let actor = sim.actors[idx];\n" : ""}${perAgentBlocks}    }
`;

  return `/// DERIVED SEAM — the tick-0 on-chain state, generated from declared facts.
///
/// One deterministic funded signer per persona agent, then every \`[accounts]\`
/// entry the mapped instructions reach, allocated program-owned and
/// zero-initialized at its declared \`space\`. That is a *baseline* starting
/// state: it is what the adapter declares, not a reconstruction of the
/// protocol's real launch conditions, and nothing here is evidence about the
/// program's behavior on its own.
///
/// This file is preserved by \`riptide sim refresh\`, so edits survive
/// regeneration. Widen the genesis here when the baseline is not the scenario
/// you want to test.
pub fn init(sim: &mut Simulation) -> Result<()> {
    sim.agents = build_agents();
    sim.runtime = build_runtime(&sim.world);

    let program_id = sim.world.program_id();
${usesAdmin ? "    let admin = sim.world.admin_pubkey();\n" : ""}
    for idx in 0..sim.agents.len() {
        let actor = sim.world.register_keypair(genesis_actor_keypair(idx));
        sim.world.airdrop(&actor, GENESIS_ACTOR_LAMPORTS)?;
        sim.actors.push(actor);
    }
${sharedBlocks.length > 0 ? `\n${sharedBlocks}` : ""}${perAgentLoop}
    Ok(())
}`;
}

function renderSharedAccountBlock(step: GenesisAccountStep): string {
  return `    // [accounts.${step.name}] kind = "${step.kind}", space = ${step.space}
    let genesis_${step.ident} = ${renderAddressExpr(step, false)};
    sim.accounts.${step.ident}.insert(${rustStr(step.name)}, genesis_${step.ident});
${renderAllocate(step, "    ")}`;
}

/**
 * Allocates the account at its declared space. A zero-space account (a PDA
 * signer such as a pool authority) holds no data, so only its address exists.
 */
function renderAllocate(step: GenesisAccountStep, indent: string): string {
  if (step.space === 0) return `${indent}// space = 0: an address only (a signer PDA), nothing to allocate\n`;
  return `${indent}genesis_allocate(&mut sim.world, genesis_${step.ident}, ${renderOwnerExpr(step)}, ${step.space}usize)?;\n`;
}

function renderAgentAccountBlock(step: GenesisAccountStep): string {
  return `        // [accounts.${step.name}] kind = "${step.kind}", space = ${step.space}
        let genesis_${step.ident} = ${renderAddressExpr(step, true)};
        sim.accounts.${step.ident}.insert_agent(idx, genesis_${step.ident});
${renderAllocate(step, "        ")}`;
}

/**
 * The deriving program: `program:self` (and every non-PDA account) belongs to the
 * program under test; an explicit `pda.program` owns the accounts it derives.
 */
function renderOwnerExpr(step: GenesisAccountStep): string {
  if (step.address.form === "pda" && step.address.programBase58 !== undefined) {
    return pubkeyLiteral(step.address.programBase58);
  }
  return "program_id";
}

function renderAddressExpr(step: GenesisAccountStep, inAgentLoop: boolean): string {
  const program = renderOwnerExpr(step);
  if (step.address.form === "synthetic") {
    // Nothing in the adapter or IDL constrains this address, so genesis picks a
    // stable one derived from the program id and the account name.
    const seeds = [
      "GENESIS_NAMESPACE",
      `${rustStr(step.name)}.as_bytes()`,
      ...(inAgentLoop ? ["&(idx as u64).to_le_bytes()"] : [])
    ];
    return `Pubkey::find_program_address(&[${seeds.join(", ")}], &${program}).0`;
  }
  const seeds = step.address.seeds.map((seed) => renderSeedExpr(seed));
  return `Pubkey::find_program_address(&[${seeds.join(", ")}], &${program}).0`;
}

function renderSeedExpr(seed: GenesisSeed): string {
  switch (seed.form) {
    case "literal":
      return `${rustStr(seed.value)}.as_bytes()`;
    case "pubkey":
      return `${pubkeyLiteral(seed.base58)}.as_ref()`;
    case "program":
      return seed.base58 === "self" ? "program_id.as_ref()" : `${pubkeyLiteral(seed.base58)}.as_ref()`;
    case "adminSigner":
      return "admin.as_ref()";
    case "agentSigner":
      return "actor.as_ref()";
    case "account":
      return `genesis_${seed.ident}.as_ref()`;
  }
}

export function findIdlInstruction(idl: GenericIdl, name: string): GenericInstruction | undefined {
  const target = normalizeIdlName(name);
  return idl.instructions.find((ix) => normalizeIdlName(ix.name) === target);
}

function normalizeIdlName(value: string): string {
  return value.replace(/-/g, "_").toLowerCase();
}


// Resolve an adapter/IDL `address` (well-known alias or base58 literal) to a
// rust `Pubkey` expression.
function pubkeyExpr(value: string): string {
  const known = wellKnownPubkey(value);
  return pubkeyLiteral(known ?? value);
}

function pubkeyLiteral(base58: string): string {
  return `Pubkey::from_str(${rustStr(base58)}).expect("generated pubkey literal is valid")`;
}

const NUMERIC_RUST_TYPES = new Set([
  "u8",
  "u16",
  "u32",
  "u64",
  "u128",
  "i8",
  "i16",
  "i32",
  "i64",
  "i128"
]);

export function isNumericRustType(ty: string): boolean {
  return NUMERIC_RUST_TYPES.has(ty);
}

const DECIMAL = /^-?[0-9]+$/;

/**
 * Every `[instructions].<name>.args` integer that does not fit its IDL type, as
 * one sentence each. Rust would refuse the literal with an error about the
 * generated crate, or, below 2^64 after TOML rounding, take a different number.
 */
export function argLiteralProblems(adapter: Adapter, idl: GenericIdl): string[] {
  const problems: string[] = [...personaArgProblems(adapter, idl)];
  for (const [ixName, mapping] of Object.entries(adapter.instructions)) {
    const instruction = findIdlInstruction(idl, ixName);
    if (!instruction) continue;
    for (const slot of mapping.requires ?? []) {
      if (!instruction.accounts.some((account) => account.name === slot)) {
        problems.push(
          `[instructions].${ixName}.requires names \`${slot}\`, which is not an account of ${ixName} (it has ${instruction.accounts.map((account) => account.name).join(", ")})`
        );
      }
    }
    const derivedSlots = new Set(planInstructionResolution(instruction, idl)?.steps.map((step) => step.account));
    for (const slot of Object.keys(mapping.account_entries ?? {})) {
      const account = instruction.accounts.find((candidate) => candidate.name === slot);
      if (!account) {
        problems.push(
          `[instructions].${ixName}.account_entries names \`${slot}\`, which is not an account of ${ixName} (it has ${instruction.accounts.map((entry) => entry.name).join(", ")})`
        );
      } else if (account.signer) {
        problems.push(`[instructions].${ixName}.account_entries names \`${slot}\`, a signer seat: an [accounts] entry has no key to sign with`);
      } else if (derivedSlots.has(slot)) {
        problems.push(
          `[instructions].${ixName}.account_entries names \`${slot}\`, whose address the IDL derives (a PDA, a fixed address or a \`has_one\` relation): the sim sends the derived account, so no [accounts] entry can fill it; leave it out`
        );
      }
    }
    for (const arg of argLeaves(instruction.args, idl)) {
      const ty = argRustType(arg.type);
      if (mapping.amount === arg.path && !(isScalarArg(arg.type) && isNumericRustType(ty))) {
        problems.push(`[instructions].${ixName}.amount names \`${arg.path}\`, which is no integer: bind it under args instead`);
      }
      if (!Object.prototype.hasOwnProperty.call(mapping.args ?? {}, arg.path)) continue;
      const value = mapping.args[arg.path];
      if (!isScalarArg(arg.type)) {
        const problem = choiceProblem(value!, arg.type, idl);
        if (problem) problems.push(`[instructions].${ixName}.args.${arg.path} = ${JSON.stringify(value)} ${problem}`);
        continue;
      }
      if (!isNumericRustType(ty)) continue;
      const exact = typeof value === "number" ? BigInt(value) : typeof value === "string" && DECIMAL.test(value) ? BigInt(value) : null;
      if (exact === null) continue;
      const bits = BigInt(Number(ty.slice(1)));
      const [min, max] = ty.startsWith("u") ? [0n, (1n << bits) - 1n] : [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n];
      if (exact < min || exact > max) {
        problems.push(
          `[instructions].${ixName}.args.${arg.path} = ${exact} does not fit the IDL type ${ty} (${min} to ${max})`
        );
      }
    }
  }
  return problems;
}

/** Why an adapter cannot give a non-scalar arg this value. */
function choiceProblem(value: ArgLiteral, type: GenericTypeRef, idl: GenericIdl): string | undefined {
  if (choiceExpr(value, type, idl) !== undefined) return undefined;
  if (typeof type === "object" && "option" in type) {
    return `is an option: an adapter can only leave it out, as "${NO_VALUE}"; send any other value from a hand-authored flow`;
  }
  const variants = unitVariants(type, idl);
  return variants
    ? `is not a variant of \`${definedTypeOf(idl, type)!.name}\` (${variants.map((name) => `"${name}"`).join(", ")})`
    : "is a list or a type the adapter cannot write: send this instruction from a hand-authored flow";
}

/**
 * Each `@persona.<key>` an instruction arg reads, checked against every persona
 * that can send it. The generated reader falls back to 0, false or the default
 * address for a key that is unset or of the wrong kind, and casts the integer
 * to the arg's type, so without this an LP that forgot `amount_b` deposits zero.
 */
function personaArgProblems(adapter: Adapter, idl: GenericIdl): string[] {
  const problems: string[] = [];
  for (const [ixName, mapping] of Object.entries(adapter.instructions)) {
    const instruction = findIdlInstruction(idl, ixName);
    if (!instruction) continue;
    for (const arg of argLeaves(instruction.args, idl)) {
      if (!isScalarArg(arg.type)) continue;
      const value = (mapping.args ?? {})[arg.path];
      if (typeof value !== "string" || !value.startsWith("@persona.")) continue;
      const key = value.slice("@persona.".length);
      const ty = argRustType(arg.type);
      const reads = `[instructions].${ixName}.args.${arg.path} reads \`${value}\``;
      for (const [personaName, persona] of Object.entries(adapter.personas)) {
        const sends =
          (persona.action_weights[mapping.action] ?? 0) > 0 ||
          persona.triggers.some((trigger) => trigger.then === mapping.action && trigger.weight_boost > 0);
        if (!sends) continue;
        const where = `[personas].${personaName}`;
        if (!Object.prototype.hasOwnProperty.call(persona.persona_args, key)) {
          problems.push(
            `${reads}, but ${where} sends ${mapping.action} without setting persona_args.${key}, so every ${ixName} it sends would carry ${defaultArgExpr(ty).replace(/ as \w+$/, "")}; set it in ${where}.persona_args`
          );
          continue;
        }
        const problem = personaValueProblem(persona.persona_args[key], ty);
        if (problem) problems.push(`${reads}: ${where}.persona_args.${key} ${problem}`);
      }
    }
  }
  return problems;
}

/** Why `value` would not reach an arg of Rust type `ty` as written, if it would not. */
function personaValueProblem(value: ArgLiteral | undefined, ty: string): string | undefined {
  if (ty === "bool") {
    return typeof value === "boolean" || value === 0 || value === 1 ? undefined : `is ${JSON.stringify(value)}, not true or false`;
  }
  if (ty === "Pubkey") {
    if (typeof value !== "string") return `is ${JSON.stringify(value)}, not a base58 address`;
    const bytes = decodeBase58(value);
    return bytes && bytes.length === 32 ? undefined : `is \`${value}\`, not a base58 address of 32 bytes`;
  }
  if (isNumericRustType(ty)) {
    if (typeof value !== "number") {
      return `is ${JSON.stringify(value)}, not an integer: a persona value is read as a TOML integer (within i64)`;
    }
    const exact = BigInt(value);
    const bits = BigInt(Number(ty.slice(1)));
    const [min, max] = ty.startsWith("u") ? [0n, (1n << bits) - 1n] : [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n];
    return exact < min || exact > max ? `= ${exact} does not fit the IDL type ${ty} (${min} to ${max})` : undefined;
  }
  return undefined;
}

export function argRustType(typeRef: GenericTypeRef): string {
  if (typeof typeRef === "string") {
    if (NUMERIC_RUST_TYPES.has(typeRef)) return typeRef;
    switch (typeRef) {
      case "bool":
        return "bool";
      case "string":
      case "String":
        return "String";
      case "bytes":
        return "Vec<u8>";
      case "pubkey":
      case "publicKey":
      case "Pubkey":
        return "Pubkey";
      default:
        return "u64";
    }
  }
  // Complex types are bound via persona_args/defaults; the value expression
  // falls back to Default::default().
  return "u64";
}

function rustBool(value: boolean): string {
  return value ? "true" : "false";
}

function rustFloat(value: number): string {
  return Number.isFinite(value) ? `${value}f64` : "0f64";
}

function rustStr(value: string): string {
  return JSON.stringify(value);
}

function pascalCase(value: string): string {
  return value
    .split(/[^a-zA-Z0-9]+|(?=[A-Z])/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("");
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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
