// Compiles a `[genesis]` recipe into `src/genesis.rs`: actors, fixtures and
// the program instructions that build tick 0, unrolled per actor, each step
// signed exactly as bound and checked against its `expect`, then the exports
// the executor reads. Regenerated on every `sim generate`.
import type { Adapter } from "../schemas/adapter.js";
import {
  fixtureForEach,
  genesisLeaves,
  parseGenesisReference,
  type Genesis,
  type GenesisAddress,
  type GenesisFixture,
  type GenesisArg,
  type GenesisSwept,
  type GenesisStep
} from "../schemas/genesis.js";
import { AccountLayouts } from "./account-layout.js";
import { definedTypeOf, type GenericIdl, type GenericInstruction, type GenericTypeRef } from "./idl.js";
import { argRustType, executorAccountRoles, findIdlInstruction } from "./render-flows.js";
import { wellKnownPubkey } from "./well-known.js";
import { pascalCase, rustIdent, rustTypeName } from "./render-types.js";
import { renderSemantics } from "./render-invariants.js";
import { planInstructionResolution } from "./resolve-plan.js";

export interface CompiledRecipe {
  problems: string[];
  genesisRs?: string;
}

/** An actor the current statement runs as, or none outside a `for_each`. */
type Actor = string | undefined;

/** The bytes a program_account fixture allocates: its `space`, else its IDL type's size. */
function programAccountSpace(fixture: Extract<GenesisFixture, { kind: "program_account" }>, layouts: AccountLayouts): number {
  if (fixture.space !== undefined) return fixture.space;
  const sized = layouts.accountSize(fixture.account!);
  if (!("size" in sized)) throw new Error(`program_account ${fixture.id} has no size; compileProblems refuses it`);
  return sized.size;
}

/** Why a program_account fixture has no size, or a capacity below its type's. */
function programAccountProblems(genesis: Genesis, idl: GenericIdl): string[] {
  const layouts = new AccountLayouts(idl);
  const problems: string[] = [];
  genesis.fixtures.forEach((fixture, index) => {
    if (fixture.kind !== "program_account" || fixture.account === undefined) return;
    const where = `genesis.fixtures[${index}] (\`${fixture.id}\`).account`;
    const sized = layouts.accountSize(fixture.account);
    if ("size" in sized) {
      if (fixture.space !== undefined && fixture.space < sized.size) {
        problems.push(`${where}: \`${fixture.account}\` takes ${sized.size} bytes, more than space = ${fixture.space}`);
      }
    } else if (sized.problem === "unknown") {
      problems.push(
        `${where}: the IDL has no account type \`${fixture.account}\` with fields (it has ${sized.types.map((type) => `\`${type}\``).join(", ") || "none"}); name one, or give space`
      );
    } else if (sized.problem === "ambiguous") {
      problems.push(`${where}: \`${fixture.account}\` reads as each of ${sized.types.map((type) => `\`${type}\``).join(", ")}; give space`);
    } else if (fixture.space === undefined) {
      problems.push(`${where}: \`${sized.type}\` has a field whose size varies (a vec, string or option), so give space: the capacity to allocate`);
    }
  });
  return problems;
}

export function compileRecipe(adapter: Adapter, idl: GenericIdl): CompiledRecipe {
  const genesis = adapter.genesis!;
  const problems = compileProblems(adapter, genesis, idl);
  if (problems.length > 0) return { problems };
  return { problems, genesisRs: emit(genesis, idl) };
}

/** What this compiler cannot build yet, and what the executor needs the recipe to export. */
function compileProblems(adapter: Adapter, genesis: Genesis, idl: GenericIdl): string[] {
  const problems: string[] = programAccountProblems(genesis, idl);
  if (genesis.actors.length === 0) {
    problems.push("genesis.actors: a recipe declares its population; add a [[genesis.actors]] entry per actor");
  }
  genesis.steps.forEach((step, index) => {
    const where = `genesis.steps[${index}] (\`${step.id}\`)`;
    const instruction = findIdlInstruction(idl, step.instruction);
    if (!instruction) return;
    const plan = planInstructionResolution(instruction, idl);
    if (!plan) {
      problems.push(`${where}: \`${instruction.name}\` cannot be resolved from its IDL, so a recipe cannot send it yet`);
      return;
    }
    for (const [slot, address] of Object.entries(step.accounts)) {
      const reference = typeof address === "string" ? parseGenesisReference(address) : undefined;
      const fixture = reference && genesis.fixtures.find((candidate) => candidate.id === reference.name);
      if (fixture?.kind === "program_account" && !plan.free.includes(slot)) {
        problems.push(
          `${where}.accounts.${slot}: \`${instruction.name}\` derives \`${slot}\` (a PDA), but program_account \`${fixture.id}\` is a keypair address; leave the slot to the IDL and let the program create it`
        );
      }
    }
    for (const free of plan.free) {
      // A free program slot (`token_program`) takes the well-known program, as actions do.
      if (!(free in step.signers) && !(free in step.accounts) && !wellKnownPubkey(free)) {
        problems.push(`${where}.accounts: \`${free}\` of \`${instruction.name}\` cannot be derived from the IDL; bind it under accounts`);
      }
    }
    const snapshots = [...Object.values(step.accounts), ...step.remaining.map((entry) => entry.account)].filter(
      (address) => typeof address !== "string"
    );
    if (snapshots.length > 0) problems.push(`${where}: snapshot accounts are not built into a sim yet`);
  });

  // A semantic check reads its roles for every run, so the recipe exports each
  // one. An action reads its accounts per actor: an actor with no export or
  // binding for one skips that action, naming it, but an account no actor is
  // ever given is a recipe mistake.
  const executor = executorAccountRoles(adapter, idl);
  const semantic = semanticAccountRoles(adapter, idl);
  const bound = new Set(genesis.bindings.flatMap((binding) => Object.keys(binding.accounts)));
  const exported = new Map(genesis.exports.map((entry) => [entry.role, entry]));
  for (const role of new Set([...executor.shared, ...semantic.shared])) {
    const entry = exported.get(role);
    if (entry?.per_actor) problems.push(`genesis.exports: [accounts].${role} is shared, so export it without per_actor`);
    else if (!entry && semantic.shared.includes(role)) {
      problems.push(`genesis.exports: a semantic check reads [accounts].${role}, so export it from the step or fixture that creates it`);
    } else if (!entry && !bound.has(role)) {
      problems.push(`genesis.exports: an action reads [accounts].${role}, but no export or binding gives it to any actor; export it, or bind it per actor under [[genesis.bindings]]`);
    }
  }
  for (const role of new Set([...executor.agent, ...semantic.agent])) {
    const entry = exported.get(role);
    if (entry && !entry.per_actor) {
      problems.push(`genesis.exports: [accounts].${role} is per agent, so export it with per_actor = true`);
      continue;
    }
    if (!semantic.agent.includes(role)) {
      if (!entry && !bound.has(role)) {
        problems.push(`genesis.exports: an action reads [accounts].${role} for each actor, but no export or binding gives it to any; export it with per_actor = true`);
      }
      continue;
    }
    const covered = entry ? repeatedOver(genesis, parseGenesisReference(entry.from)?.name ?? "") : [];
    const missing = genesis.actors.map((actor) => actor.id).filter((id) => !covered?.includes(id));
    if (missing.length > 0) {
      problems.push(
        entry
          ? `genesis.exports: a semantic check reads [accounts].${role} for every actor, but \`${entry.from}\` has none for ${missing.join(", ")}`
          : `genesis.exports: a semantic check reads [accounts].${role} for every actor, so export it with per_actor = true`
      );
    }
  }
  return problems;
}

/**
 * The `[accounts]` roles the semantic checks read from `sim.accounts`, taken
 * from the code `renderSemantics` emits so the two cannot drift apart.
 */
function semanticAccountRoles(adapter: Adapter, idl: GenericIdl): { shared: string[]; agent: string[] } {
  const shared = new Set<string>();
  const agent = new Set<string>();
  const byIdent = new Map(Object.keys(adapter.accounts).map((name) => [rustIdent(name), name]));
  const semantics = renderSemantics(adapter, idl);
  for (const match of semantics.matchAll(/sim\.accounts\.\w+\.get\("([^"]+)"\)/g)) shared.add(match[1]!);
  for (const match of semantics.matchAll(/sim\.accounts\.(\w+)\.agent\(/g)) {
    const name = byIdent.get(match[1]!);
    if (name) agent.add(name);
  }
  return { shared: [...shared].sort(), agent: [...agent].sort() };
}

function repeatedOver(genesis: Genesis, name: string): string[] | undefined {
  const fixture = genesis.fixtures.find((candidate) => candidate.id === name);
  if (fixture) return fixtureForEach(fixture);
  return genesis.steps.find((candidate) => candidate.id === name)?.for_each;
}

function emit(genesis: Genesis, idl: GenericIdl): string {
  locals = new Locals();
  const lines: string[] = [];
  const out = (line = "") => lines.push(line ? `    ${line}` : "");
  const actorIds = genesis.actors.map((actor) => actor.id);

  out("let seed = sim.world.seed();");
  out("let program_id = sim.world.program_id();");
  out("let admin = sim.world.admin_pubkey();");
  out("sim.agents = build_agents();");
  out("sim.runtime = build_runtime(&sim.world);");
  out();
  out("// Actors, in recipe order: sim.actors[i] is the actor sim.agents[i] runs as.");
  for (const actor of genesis.actors) {
    const local = actorLocal(actor.id);
    out(`let ${local} = sim.world.register_keypair(named_keypair(&seed, ${str(actor.id)}));`);
    out(`sim.world.airdrop(&${local}, ${u64(actor.lamports ?? 1_000_000_000, `actor ${actor.id} lamports`)})?;`);
    out(`sim.actors.push(${local});`);
  }

  const fresh = freshIdentities(genesis);
  if (fresh.length > 0) {
    out();
    out("// Fresh keypairs the recipe names.");
    for (const label of fresh) out(`let ${freshLocal(label)} = sim.world.register_keypair(named_keypair(&seed, ${str(label)}));`);
  }

  if (genesis.fixtures.length > 0) {
    out();
    out("// Fixtures: SPL Token mints, funded token accounts and zeroed accounts of the program.");
  }
  const layouts = new AccountLayouts(idl);
  for (const fixture of genesis.fixtures) {
    if (fixture.kind === "program_account") {
      const space = programAccountSpace(fixture, layouts);
      for (const actor of fixture.for_each ?? [undefined]) {
        const local = fixtureLocal(fixture.id, actor);
        const address = fixture.address
          ? identity(fixture.address, actor)
          : `named_pubkey(&seed, ${str(`fixture:program_account:${generatedLabel(fixture.id, actor)}`)})`;
        out(`let ${local} = sim.world.program_account(${address}, program_id, ${space}usize)?;`);
      }
      continue;
    }
    if (fixture.kind === "mint") {
      const local = fixtureLocal(fixture.id, undefined);
      out(`let ${local} = named_pubkey(&seed, ${str(`fixture:${fixture.id}`)});`);
      out(`sim.world.spl_mint(${local}, ${identity(fixture.authority, undefined)}, 0, ${fixture.decimals})?;`);
      continue;
    }
    for (const actor of fixture.for_each ?? [undefined]) {
      const local = fixtureLocal(fixture.id, actor);
      const mint = reference(fixture.mint, actor);
      const owner = identity(fixture.owner, actor);
      if (fixture.ata) {
        out(`let ${local} = sim.world.spl_associated_token_account(${owner}, ${mint}, ${u64(fixture.amount, `fixture ${generatedLabel(fixture.id, actor)} amount`)})?;`);
      } else {
        out(`let ${local} = ${identity(fixture.address!, actor)};`);
        out(`sim.world.spl_token_account(${local}, ${mint}, ${owner}, ${u64(fixture.amount, `fixture ${generatedLabel(fixture.id, actor)} amount`)})?;`);
      }
    }
  }

  const outputs = referencedOutputs(genesis);
  for (const step of genesis.steps) {
    const instruction = findIdlInstruction(idl, step.instruction)!;
    const plan = planInstructionResolution(instruction, idl)!;
    for (const actor of step.for_each ?? [undefined]) {
      out();
      emitStep(out, step, instruction, new Set(plan.free), actor, outputs.get(step.id) ?? new Set(), idl);
    }
  }

  if (genesis.exports.length > 0) {
    out();
    out("// Exports: the accounts the actions and invariants read.");
  }
  for (const entry of genesis.exports) {
    const field = rustIdent(entry.role);
    if (!entry.per_actor) {
      out(`sim.accounts.${field}.insert(${str(entry.role)}, ${reference(entry.from, undefined)});`);
      continue;
    }
    const covered = repeatedOver(genesis, parseGenesisReference(entry.from)!.name) ?? [];
    actorIds.forEach((id, index) => {
      if (covered.includes(id)) out(`sim.accounts.${field}.insert_agent(${index}, ${reference(entry.from, id)});`);
    });
  }
  if (genesis.bindings.length > 0) {
    out();
    out("// Bindings: one actor's accounts for one instruction, ahead of the exports.");
  }
  for (const binding of genesis.bindings) {
    for (const [slot, value] of Object.entries(binding.accounts)) {
      out(`sim.bindings.bind(${identity(binding.actor, undefined)}, ${str(binding.actor)}, ${str(binding.instruction)}, ${str(slot)}, ${address(value, undefined)});`);
    }
  }
  out("Ok(())");

  const body = lines.join("\n");
  const imports = [
    "expect_account",
    body.includes("ExpectedOwner::") ? "ExpectedOwner" : null,
    "named_keypair",
    body.includes("named_pubkey(") ? "named_pubkey" : null,
    body.includes("named_u64(") ? "named_u64" : null
  ].filter((item): item is string => item !== null);
  return `// @generated by riptide sim generate from [genesis] in the adapter. Do not edit by hand:
// change the recipe and rerun \`riptide sim generate\`. Authored setup goes in
// flows::after_genesis, which runs once this has.
#![allow(unused_imports, unused_variables, clippy::too_many_lines)]
${body.includes("Pubkey::from_str(") ? "use std::str::FromStr;\n\n" : ""}use riptide_sim::anyhow::{anyhow, bail, Result};
use riptide_sim::genesis::{${imports.join(", ")}};
${body.includes("AccountMeta {") ? "use riptide_sim::solana_sdk::instruction::AccountMeta;\n" : ""}${body.includes("Pubkey::from_str(") ? "use riptide_sim::solana_sdk::pubkey::Pubkey;\n" : ""}
use crate::executor::{build_agents, build_runtime};
use crate::Simulation;

/// Builds tick 0 from the recipe: every step must succeed and meet its \`expect\`.
pub fn run(sim: &mut Simulation) -> Result<()> {
${body}
}
`;
}

function emitStep(
  out: (line?: string) => void,
  step: GenesisStep,
  instruction: GenericInstruction,
  free: Set<string>,
  actor: Actor,
  outputs: Set<string>,
  idl: GenericIdl
): void {
  const label = actor ? `${step.id}[${actor}]` : step.id;
  const pascal = pascalCase(instruction.name);
  const builder = builderLocal(step.id, actor);
  out(`// step \`${label}\`: ${instruction.name}`);

  const args = { ...step.args, ...(actor ? (step.args_for[actor] ?? {}) : {}) };
  for (const [argName, whole] of Object.entries(args)) {
    for (const { value } of genesisLeaves(whole, argName)) {
      if (typeof value === "object" && "gen" in value) {
        const name = generatedLabel(value.name, actor);
        out(`let ${generatedLocal(name)} = ${value.gen === "pubkey" ? "named_pubkey" : "named_u64"}(&seed, ${str(name)});`);
      }
    }
  }
  const argFields = instruction.args
    .map((arg) => `${rustIdent(arg.name)}: ${argExpr(args[arg.name]!, arg.type, actor, `step ${label} arg ${arg.name}`, idl)}`)
    .join(", ");
  const bound = new Map<string, string>();
  for (const [slot, value] of Object.entries(step.signers)) bound.set(slot, identity(value, actor));
  for (const [slot, value] of Object.entries(step.accounts)) bound.set(slot, address(value, actor));
  for (const account of instruction.accounts) {
    const known = wellKnownPubkey(account.name);
    if (free.has(account.name) && !bound.has(account.name) && known) {
      bound.set(account.name, `Pubkey::from_str(${str(known)}).expect("well-known program id is valid")`);
    }
  }
  const freeFields = instruction.accounts
    .filter((account) => free.has(account.name) && bound.has(account.name))
    .map((account) => `${rustIdent(account.name)}: ${bound.get(account.name)}`)
    .join(", ");
  out(`let ${builder} = crate::types::${rustIdent(instruction.name)}(program_id)`);
  out(`    .args(crate::types::${pascal}InstructionData { ${argFields} })`);
  out(`    .resolve(&sim.world, crate::types::${pascal}Free { ${freeFields} })?;`);
  if (step.remaining.length > 0) {
    const metas = step.remaining
      .map((entry) => `AccountMeta { pubkey: ${address(entry.account, actor)}, is_signer: ${entry.signer}, is_writable: ${entry.writable} }`)
      .join(", ");
    out(`let ${builder} = ${builder}.remaining_accounts(vec![${metas}]);`);
  }
  // A slot the recipe binds that the IDL also derives must be the derived one.
  for (const [slot, expr] of bound) {
    if (free.has(slot)) continue;
    out(`let derived = ${builder}.resolved_accounts()?.${rustIdent(slot)}.pubkey;`);
    out(`if derived != ${expr} {`);
    out(`    bail!("genesis step \`${label}\`: ${slot} is bound to {} but ${instruction.name} derives {derived}", ${expr});`);
    out("}");
  }
  for (const slot of [...outputs].sort()) {
    out(`let ${stepLocal(step.id, actor, slot)} = ${builder}.resolved_accounts()?.${rustIdent(slot)}.pubkey;`);
  }

  const signers = unique([
    ...Object.values(step.signers).map((value) => identity(value, actor)),
    ...step.remaining.filter((entry) => entry.signer && typeof entry.account === "string").map((entry) => identity(entry.account as string, actor))
  ]);
  out("sim.world");
  out("    .transaction()");
  out(`    .instruction(${builder}.instruction())`);
  for (const signer of signers) out(`    .signer(${signer})`);
  out(`    .fee_payer(${step.fee_payer ? identity(step.fee_payer, actor) : "admin"})`);
  out("    .exact_signers()");
  out(`    .label(${str(`genesis ${label}`)})`);
  out("    .expect_success()");
  out("    .send()");
  out(`    .map_err(|error| anyhow!("genesis step \`${label}\` (${instruction.name}) failed: {error:#}"))?;`);

  step.expect.forEach((expectation) => {
    const target = address(expectation.account, actor, { step: step.id, actor });
    const checks: string[] = [];
    if (expectation.exists) checks.push(".exists()");
    if (expectation.closed) checks.push(".closed()");
    if (expectation.owner) checks.push(`.owner(ExpectedOwner::${pascalCase(expectation.owner)})`);
    if (expectation.mint) checks.push(`.mint(&${address(expectation.mint, actor, { step: step.id, actor })})`);
    if (expectation.authority) checks.push(`.authority(&${address(expectation.authority, actor, { step: step.id, actor })})`);
    if (expectation.amount !== undefined) checks.push(`.amount(${u64(expectation.amount)})`);
    if (expectation.amount_gt !== undefined) checks.push(`.amount_gt(${u64(expectation.amount_gt)})`);
    const shown = actor ? expectation.account.replace("[$actor]", `[${actor}]`) : expectation.account;
    out(`expect_account(&sim.world, &${target}, ${str(shown)})${checks.join("")}.check()?;`);
  });
}

/** Every `@step.slot` the recipe reads, by step, so each step binds only those. */
function referencedOutputs(genesis: Genesis): Map<string, Set<string>> {
  const used = new Map<string, Set<string>>();
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      const reference = value.startsWith("@") ? parseGenesisReference(value) : undefined;
      if (reference?.slot) {
        const slots = used.get(reference.name) ?? new Set<string>();
        slots.add(reference.slot);
        used.set(reference.name, slots);
      }
    } else if (value && typeof value === "object") {
      for (const inner of Object.values(value)) visit(inner);
    }
  };
  visit(genesis.steps);
  visit(genesis.exports);
  visit(genesis.bindings);
  return used;
}

function freshIdentities(genesis: Genesis): string[] {
  const labels = new Set<string>();
  const visit = (value: unknown, forEach: string[] | undefined) => {
    if (typeof value === "string" && value.startsWith("fresh:")) {
      if (value.startsWith("fresh:shared:") || !forEach) labels.add(value);
      else for (const actor of forEach) labels.add(`${value}[${actor}]`);
    } else if (value && typeof value === "object") {
      for (const inner of Object.values(value)) visit(inner, forEach);
    }
  };
  for (const fixture of genesis.fixtures) visit(fixture, fixtureForEach(fixture));
  for (const step of genesis.steps) visit(step, step.for_each);
  return [...labels].sort();
}

function identity(value: string, actor: Actor): string {
  if (value === "admin") return "admin";
  if (value === "$actor") return actorLocal(actor!);
  if (value.startsWith("fresh:")) {
    return freshLocal(value.startsWith("fresh:shared:") || !actor ? value : `${value}[${actor}]`);
  }
  return actorLocal(value);
}

function address(value: GenesisAddress, actor: Actor, current?: { step: string; actor: Actor }): string {
  if (typeof value !== "string") throw new Error("snapshot addresses are refused before emitting");
  return value.startsWith("@") ? reference(value, actor, current) : identity(value, actor);
}

function reference(value: string, actor: Actor, current?: { step: string; actor: Actor }): string {
  const parsed = parseGenesisReference(value)!;
  const who = parsed.actor === "$actor" ? actor : parsed.actor;
  if (parsed.slot) return stepLocal(parsed.name, current && parsed.name === current.step ? current.actor : who, parsed.slot);
  return fixtureLocal(parsed.name, who);
}

/**
 * `value` as a Rust expression of IDL type `type`: a struct literal of the
 * types.rs struct, an enum variant, an array or vec of its entries, or a
 * leaf. A swept leaf records under `site`, extended by its path
 * (`step open arg config.ltv_bps`).
 */
function argExpr(value: GenesisArg, type: GenericTypeRef, actor: Actor, site: string, idl: GenericIdl): string {
  if (typeof type === "object" && type !== null) {
    const defined = definedTypeOf(idl, type);
    if (defined?.type.kind === "struct") {
      const table = value as Record<string, GenesisArg>;
      const fields = defined.type.fields.map(
        (field) => `${rustIdent(field.name)}: ${argExpr(table[field.name]!, field.type, actor, `${site}.${field.name}`, idl)}`
      );
      return `crate::types::${rustTypeName(defined.name)} { ${fields.join(", ")} }`;
    }
    if (defined?.type.kind === "enum") return `crate::types::${rustTypeName(defined.name)}::${rustTypeName(String(value))}`;
    if ("array" in type || "vec" in type) {
      const inner = "array" in type ? type.array[0] : type.vec;
      const entries = (value as GenesisArg[]).map((entry, index) => argExpr(entry, inner, actor, `${site}[${index}]`, idl));
      return "array" in type ? `[${entries.join(", ")}]` : `vec![${entries.join(", ")}]`;
    }
  }
  return leafExpr(value, argRustType(type), actor, site);
}

function leafExpr(value: GenesisArg, ty: string, actor: Actor, site: string): string {
  if (typeof value === "object" && !Array.isArray(value) && "sweep" in value) return swept(value as GenesisSwept, ty, site);
  if (typeof value === "object" && !Array.isArray(value)) {
    const leaf = value as { gen?: string; name?: string; ref?: string };
    if (leaf.gen !== undefined) return generatedLocal(generatedLabel(leaf.name!, actor));
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[(\$actor|[A-Za-z_][A-Za-z0-9_]*)\])?$/.exec(leaf.ref!)!;
    const who = match[2] === "$actor" ? actor : match[2];
    return generatedLocal(generatedLabel(match[1]!, who));
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (ty === "Pubkey") return `Pubkey::from_str(${str(String(value))}).expect("recipe address is valid")`;
  if (ty === "String") return `${str(String(value))}.to_string()`;
  return `${BigInt(value as number | string)}_${ty}`;
}

function generatedLabel(name: string, actor: Actor): string {
  return actor ? `${name}[${actor}]` : name;
}

/** A u64 literal or swept value; `site` names the setup value a swept one sets, recorded by the run. */
function u64(value: number | string | boolean | GenesisSwept, site?: string): string {
  if (typeof value === "object") return swept(value, "u64", site);
  return `${BigInt(value as number | string)}_u64`;
}

/** The run's swept value for `value.sweep`, scaled into an integer of type `ty`, recorded under `site` when it sets up the run. */
function swept(value: GenesisSwept, ty: string, site?: string): string {
  return `riptide_sim::genesis::swept::<${ty}>(&sim.world, ${str(value.sweep)}, ${str(plainDecimal(value.scale))}, ${str(plainDecimal(value.default))}, ${site === undefined ? "None" : `Some(${str(site)})`})?`;
}

/** A non-negative number as a plain decimal, never in exponent form: `1e21` is `1000000000000000000000`. */
export function plainDecimal(value: number): string {
  const [mantissa, exponentText] = String(value).split("e");
  const exponent = Number(exponentText ?? 0);
  const [whole, fraction = ""] = mantissa!.split(".");
  const digits = whole! + fraction;
  const point = whole!.length + exponent;
  if (point <= 0) return `0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return digits + "0".repeat(point - digits.length);
  return `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/**
 * The Rust locals of one genesis.rs, one per thing they name. A name is read
 * from its parts (`fixture_b_ata_ben`), so two things can read alike (fixture
 * `b_ata` for Ben and a shared fixture `b_ata_ben`, or ids that differ only in
 * case); the second gets a suffix instead of shadowing the first.
 */
class Locals {
  private readonly byThing = new Map<string, string>();
  private readonly taken = new Set<string>();

  name(thing: unknown[], readable: string): string {
    const key = JSON.stringify(thing);
    const known = this.byThing.get(key);
    if (known) return known;
    let local = readable;
    for (let n = 2; this.taken.has(local); n++) local = `${readable}_${n}`;
    this.byThing.set(key, local);
    this.taken.add(local);
    return local;
  }
}

let locals = new Locals();

const actorLocal = (id: string) => locals.name(["actor", id], `actor_${rustIdent(id)}`);
const freshLocal = (label: string) => locals.name(["fresh", label], `fresh_${rustIdent(label.slice("fresh:".length))}`);
const fixtureLocal = (id: string, actor: Actor) =>
  locals.name(["fixture", id, actor ?? null], `fixture_${rustIdent(id)}${actor ? `_${rustIdent(actor)}` : ""}`);
const stepLocal = (id: string, actor: Actor, slot: string) =>
  locals.name(["step", id, actor ?? null, slot], `step_${rustIdent(id)}${actor ? `_${rustIdent(actor)}` : ""}_${rustIdent(slot)}`);
const builderLocal = (id: string, actor: Actor) =>
  locals.name(["builder", id, actor ?? null], `step_${rustIdent(id)}${actor ? `_${rustIdent(actor)}` : ""}`);
const generatedLocal = (label: string) => locals.name(["generated", label], `gen_${rustIdent(label)}`);

function str(value: string): string {
  return JSON.stringify(value);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
