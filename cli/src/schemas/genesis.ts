// The `[genesis]` recipe of a format-2 adapter: who exists at tick 0, the
// mints and token accounts they hold, and the program instructions that build
// the protocol, each signed exactly as bound. The adapter-only checks live
// here; the ones that need the IDL (signer seats, slots, args) run in
// `sim generate`.
import { z } from "zod";

import { MAX_EXACT_DIGITS, significantDigits } from "../decimal.js";
import { ArgLiteralSchema } from "./arg-literal.js";

const Ident = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "use letters, digits and _, not starting with a digit");

/** An address: `admin`, an actor id, `$actor`, `fresh:<name>`, `fresh:shared:<name>` or a reference. */
const AddressSchema = z.union([z.string().min(1), z.object({ snapshot: z.string().min(1) }).strict()]);
export type GenesisAddress = z.infer<typeof AddressSchema>;

const GeneratedSchema = z.object({ gen: z.enum(["pubkey", "u64"]), name: Ident }).strict();
const ValueRefSchema = z.object({ ref: z.string().min(1) }).strict();
/**
 * A number the run's `[sim.sweep]` sets: the swept value times `scale`,
 * rounded down, or `default` times `scale` in a run that sweeps nothing.
 */
/** A float the CLI and the runtime print as the same decimal. */
const exactDecimal = (value: number) => significantDigits(value) <= MAX_EXACT_DIGITS;
const SweptSchema = z.object({
  sweep: Ident,
  scale: z
    .number()
    .positive()
    .max(1e19, "a scale above 10^19 makes any coordinate of 1 or more too large for u64")
    .refine(exactDecimal, "use at most 15 significant digits, the most a binary float carries exactly")
    .default(1),
  default: z.number().nonnegative().refine(exactDecimal, "use at most 15 significant digits, the most a binary float carries exactly")
}).strict();
export type GenesisSwept = z.infer<typeof SweptSchema>;
const AmountSchema = z.union([ArgLiteralSchema, SweptSchema]);
/** One value a recipe gives: a literal, a generated value, a reference to one, or a swept number. */
export type GenesisLeaf =
  | z.infer<typeof ArgLiteralSchema>
  | z.infer<typeof GeneratedSchema>
  | z.infer<typeof ValueRefSchema>
  | GenesisSwept;
/**
 * A step arg: a leaf, or, for an IDL struct, array or vec, a table of fields
 * or a list whose entries are args themselves (`config = { ltv_bps = 7500,
 * deposit_limit = { sweep = "cap", scale = 1 } }`).
 */
export type GenesisArg = GenesisLeaf | GenesisArg[] | { [field: string]: GenesisArg };
const StepArgSchema: z.ZodType<GenesisArg> = z.lazy(() =>
  z.union([
    ArgLiteralSchema,
    GeneratedSchema,
    ValueRefSchema,
    SweptSchema,
    z.array(StepArgSchema),
    z.record(z.string(), StepArgSchema)
  ])
);

/** Whether `value` is a leaf the recipe names by its own keys: `gen`, `ref` or `sweep`. */
export function isSpecialLeaf(
  value: GenesisArg
): value is z.infer<typeof GeneratedSchema> | z.infer<typeof ValueRefSchema> | GenesisSwept {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return GeneratedSchema.safeParse(value).success || ValueRefSchema.safeParse(value).success || SweptSchema.safeParse(value).success;
}

/**
 * Every leaf of `value`, with its path below the arg (`config.ltv_bps`,
 * `weights[2]`): the one walk every reader of step args uses, so a value
 * nested in a struct is checked, generated and swept like a top-level one.
 */
export function genesisLeaves(value: GenesisArg, path: string): Array<{ path: string; value: GenesisLeaf }> {
  if (Array.isArray(value)) return value.flatMap((entry, index) => genesisLeaves(entry, `${path}[${index}]`));
  if (value !== null && typeof value === "object" && !isSpecialLeaf(value)) {
    return Object.entries(value).flatMap(([field, entry]) => genesisLeaves(entry, `${path}.${field}`));
  }
  return [{ path, value: value as GenesisLeaf }];
}

const ActorSchema = z.object({
  id: Ident,
  persona: z.string().min(1),
  lamports: AmountSchema.optional()
}).strict();

const MintFixtureSchema = z.object({
  id: Ident,
  kind: z.literal("mint"),
  program: z.literal("token").default("token"),
  decimals: z.number().int().min(0).max(255),
  authority: z.string().min(1).default("admin")
}).strict();

const TokenAccountFixtureSchema = z.object({
  id: Ident,
  kind: z.literal("token_account"),
  mint: z.string().min(1),
  ata: z.boolean().optional(),
  address: z.string().min(1).optional(),
  for_each: z.array(z.string().min(1)).optional(),
  owner: z.string().min(1),
  amount: AmountSchema.default(0)
}).strict();

/**
 * An account the program under test owns, allocated zeroed and rent-exempt at
 * tick 0 for the program's own initializer to fill (a native program's state
 * account, which the client creates before calling it). Its size is the IDL
 * account type's (`account`), an explicit `space`, or both: `space` then is the
 * capacity, at least the type's size.
 */
const ProgramAccountFixtureSchema = z.object({
  id: Ident,
  kind: z.literal("program_account"),
  account: z.string().min(1).optional(),
  space: z.number().int().min(0).max(10 * 1024 * 1024).optional(),
  address: z.string().min(1).optional(),
  for_each: z.array(z.string().min(1)).optional()
}).strict();

const FixtureSchema = z.discriminatedUnion("kind", [MintFixtureSchema, TokenAccountFixtureSchema, ProgramAccountFixtureSchema]);
export type GenesisFixture = z.infer<typeof FixtureSchema>;

/** The actors a fixture repeats over; undefined when it is one shared account. */
export function fixtureForEach(fixture: GenesisFixture): string[] | undefined {
  return fixture.kind === "mint" ? undefined : fixture.for_each;
}

const ExpectSchema = z.object({
  account: z.string().min(1),
  exists: z.boolean().optional(),
  closed: z.boolean().optional(),
  owner: z.enum(["program", "token", "system"]).optional(),
  mint: z.string().min(1).optional(),
  authority: z.string().min(1).optional(),
  amount: ArgLiteralSchema.optional(),
  amount_gt: ArgLiteralSchema.optional()
}).strict();

const RemainingSchema = z.object({
  account: AddressSchema,
  writable: z.boolean().default(false),
  signer: z.boolean().default(false)
}).strict();

const StepSchema = z.object({
  id: Ident,
  instruction: z.string().min(1),
  for_each: z.array(z.string().min(1)).optional(),
  signers: z.record(z.string(), z.string().min(1)).default({}),
  fee_payer: z.string().min(1).optional(),
  accounts: z.record(z.string(), AddressSchema).default({}),
  args: z.record(z.string(), StepArgSchema).default({}),
  args_for: z.record(z.string(), z.record(z.string(), StepArgSchema)).default({}),
  remaining: z.array(RemainingSchema).default([]),
  expect: z.array(ExpectSchema).default([])
}).strict();
export type GenesisStep = z.infer<typeof StepSchema>;

const ExportSchema = z.object({
  role: z.string().min(1),
  from: z.string().min(1),
  per_actor: z.boolean().default(false)
}).strict();

const BindingSchema = z.object({
  actor: z.string().min(1),
  instruction: z.string().min(1),
  accounts: z.record(z.string(), AddressSchema)
}).strict();

export const GenesisSchema = z.object({
  actors: z.array(ActorSchema).default([]),
  fixtures: z.array(FixtureSchema).default([]),
  steps: z.array(StepSchema).default([]),
  exports: z.array(ExportSchema).default([]),
  bindings: z.array(BindingSchema).default([])
}).strict();
export type Genesis = z.infer<typeof GenesisSchema>;

/** A parsed `@name`, `@name[actor]`, `@name.slot` or `@name[actor].slot`. */
export interface GenesisReference {
  name: string;
  actor?: string;
  slot?: string;
}

const REFERENCE = /^@([A-Za-z_][A-Za-z0-9_]*)(?:\[(\$actor|[A-Za-z_][A-Za-z0-9_]*)\])?(?:\.([A-Za-z_][A-Za-z0-9_]*))?$/;

export function parseGenesisReference(value: string): GenesisReference | undefined {
  const match = REFERENCE.exec(value);
  if (!match) return undefined;
  return { name: match[1]!, ...(match[2] ? { actor: match[2] } : {}), ...(match[3] ? { slot: match[3] } : {}) };
}

/** What the recipe has defined by the time a step is checked. */
interface Scope {
  actors: Set<string>;
  /** Fixtures and earlier steps, with the actors each repeats over (undefined: not repeated). */
  outputs: Map<string, { kind: GenesisFixture["kind"] | "step"; forEach?: string[] }>;
  generated: Map<string, { forEach?: string[] }>;
}

/**
 * The recipe's problems that need only the adapter, each naming where it is:
 * unknown actors and personas, repeated ids, references to nothing or to a
 * later step, a repeated output referenced without its actor, exports to a
 * role `[accounts]` does not declare or pins, bindings for unknown actions.
 */
export function genesisProblems(
  genesis: Genesis,
  adapter: {
    personas: Record<string, unknown>;
    accounts: Record<string, { address?: string; owner?: unknown }>;
    instructions: Record<string, unknown>;
  }
): string[] {
  const problems: string[] = [];
  const scope: Scope = { actors: new Set(), outputs: new Map(), generated: new Map() };

  genesis.actors.forEach((actor, index) => {
    const where = `genesis.actors[${index}]`;
    if (actor.id === "admin") problems.push(`${where}: \`admin\` is the sim's own identity; give the actor another id`);
    if (scope.actors.has(actor.id)) problems.push(`${where}: actor \`${actor.id}\` is declared twice`);
    if (!Object.prototype.hasOwnProperty.call(adapter.personas, actor.persona)) {
      problems.push(`${where}: persona \`${actor.persona}\` is not under [personas] (it has ${names(adapter.personas)})`);
    }
    scope.actors.add(actor.id);
  });

  const defineOutput = (id: string, where: string, kind: GenesisFixture["kind"] | "step", forEach?: string[]) => {
    if (scope.outputs.has(id)) problems.push(`${where}: \`${id}\` is already a fixture or step id`);
    scope.outputs.set(id, { kind, ...(forEach ? { forEach } : {}) });
  };
  const checkForEach = (forEach: string[] | undefined, where: string) => {
    if (forEach?.length === 0) problems.push(`${where}.for_each: name at least one actor, or leave for_each out`);
    const seen = new Set<string>();
    for (const actor of forEach ?? []) {
      if (!scope.actors.has(actor)) problems.push(`${where}.for_each: \`${actor}\` is not a [[genesis.actors]] id`);
      if (seen.has(actor)) problems.push(`${where}.for_each: \`${actor}\` is listed twice`);
      seen.add(actor);
    }
  };

  genesis.fixtures.forEach((fixture, index) => {
    const where = `genesis.fixtures[${index}] (\`${fixture.id}\`)`;
    if (fixture.kind === "mint") {
      checkIdentity(fixture.authority, `${where}.authority`, undefined, scope, problems);
      defineOutput(fixture.id, where, "mint");
      return;
    }
    checkForEach(fixture.for_each, where);
    if (fixture.kind === "program_account") {
      if (fixture.account === undefined && fixture.space === undefined) {
        problems.push(`${where}: give \`account = "<IDL account type>"\` (its size comes from the IDL), \`space = <bytes>\`, or both`);
      }
      if (fixture.address !== undefined && !fixture.address.startsWith("fresh:")) {
        problems.push(`${where}.address: \`${fixture.address}\` is not \`fresh:<name>\``);
      }
      defineOutput(fixture.id, where, "program_account", fixture.for_each);
      return;
    }
    if ((fixture.ata === true) === (fixture.address !== undefined)) {
      problems.push(`${where}: give exactly one of \`ata = true\` or \`address = "fresh:<name>"\``);
    }
    if (fixture.address !== undefined && !fixture.address.startsWith("fresh:")) {
      problems.push(`${where}.address: \`${fixture.address}\` is not \`fresh:<name>\``);
    }
    const mint = parseGenesisReference(fixture.mint);
    if (!mint || mint.slot || mint.actor || scope.outputs.get(mint.name)?.kind !== "mint") {
      problems.push(`${where}.mint: \`${fixture.mint}\` is not \`@<mint fixture>\` declared above`);
    }
    checkIdentity(fixture.owner, `${where}.owner`, fixture.for_each, scope, problems);
    defineOutput(fixture.id, where, "token_account", fixture.for_each);
  });

  genesis.steps.forEach((step, index) => {
    const where = `genesis.steps[${index}] (\`${step.id}\`)`;
    checkForEach(step.for_each, where);
    for (const [seat, identity] of Object.entries(step.signers)) {
      checkIdentity(identity, `${where}.signers.${seat}`, step.for_each, scope, problems, { signer: true });
    }
    if (step.fee_payer !== undefined) checkIdentity(step.fee_payer, `${where}.fee_payer`, step.for_each, scope, problems, { signer: true });
    for (const [slot, address] of Object.entries(step.accounts)) {
      checkAddress(address, `${where}.accounts.${slot}`, step.for_each, scope, problems);
    }
    step.remaining.forEach((entry, remainingIndex) => {
      const at = `${where}.remaining[${remainingIndex}].account`;
      if (entry.signer && typeof entry.account === "string") checkIdentity(entry.account, at, step.for_each, scope, problems, { signer: true });
      else checkAddress(entry.account, at, step.for_each, scope, problems);
    });
    for (const actor of Object.keys(step.args_for)) {
      if (!step.for_each?.includes(actor)) problems.push(`${where}.args_for.${actor}: \`${actor}\` is not in this step's for_each`);
    }
    const argSets: Array<[string, Record<string, GenesisArg>]> = [
      [`${where}.args`, step.args],
      ...Object.entries(step.args_for).map(([actor, args]): [string, Record<string, GenesisArg>] => [`${where}.args_for.${actor}`, args])
    ];
    const definedHere = new Set<string>();
    for (const [at, args] of argSets) {
      for (const [arg, whole] of Object.entries(args)) {
        for (const { path, value } of genesisLeaves(whole, arg)) {
          if (typeof value !== "object" || "sweep" in value) continue;
          if ("gen" in value) {
            if (scope.generated.has(value.name) || definedHere.has(value.name)) {
              problems.push(`${at}.${path}: generated value \`${value.name}\` is already defined`);
            }
            definedHere.add(value.name);
          } else {
            checkValueRef(value.ref, `${at}.${path}`, step.for_each, scope, problems);
          }
        }
      }
    }
    step.expect.forEach((expectation, expectIndex) => {
      const at = `${where}.expect[${expectIndex}]`;
      checkAddress(expectation.account, `${at}.account`, step.for_each, scope, problems, step.id);
      if (expectation.mint !== undefined) checkAddress(expectation.mint, `${at}.mint`, step.for_each, scope, problems, step.id);
      if (expectation.authority !== undefined) checkAddress(expectation.authority, `${at}.authority`, step.for_each, scope, problems, step.id);
      if (expectation.exists !== undefined && expectation.closed !== undefined) {
        problems.push(`${at}: give \`exists\` or \`closed\`, not both`);
      }
    });
    for (const name of definedHere) scope.generated.set(name, step.for_each ? { forEach: step.for_each } : {});
    defineOutput(step.id, where, "step", step.for_each);
  });

  const roles = new Set<string>();
  genesis.exports.forEach((entry, index) => {
    const where = `genesis.exports[${index}]`;
    const account = adapter.accounts[entry.role];
    if (!account) {
      problems.push(`${where}.role: \`${entry.role}\` is not under [accounts] (it has ${names(adapter.accounts)})`);
    } else if (account.address !== undefined) {
      problems.push(`${where}.role: [accounts].${entry.role} pins an address, so the recipe cannot supply it`);
    }
    const source = parseGenesisReference(entry.from);
    if (account?.owner !== undefined && source && scope.outputs.get(source.name)?.kind === "program_account") {
      problems.push(
        `${where}.from: \`@${source.name}\` is owned by the program under test, but [accounts].${entry.role} names another owner; drop that owner or export another account`
      );
    }
    if (roles.has(entry.role)) problems.push(`${where}.role: \`${entry.role}\` is exported twice`);
    roles.add(entry.role);
    const from = parseGenesisReference(entry.from);
    const output = from ? scope.outputs.get(from.name) : undefined;
    if (!from || !output) {
      problems.push(`${where}.from: \`${entry.from}\` is not a fixture or step output`);
    } else if (entry.per_actor !== (from.actor === "$actor")) {
      problems.push(
        entry.per_actor
          ? `${where}.from: a per_actor export reads \`@${from.name}[$actor]...\``
          : `${where}.from: \`$actor\` needs \`per_actor = true\``
      );
    } else {
      checkReference(entry.from, `${where}.from`, entry.per_actor ? output.forEach : undefined, scope, problems);
    }
  });

  // One account per (actor, instruction, slot): a second would replace the first.
  const boundAt = new Map<string, number>();
  genesis.bindings.forEach((binding, index) => {
    const where = `genesis.bindings[${index}]`;
    for (const slot of Object.keys(binding.accounts)) {
      const key = JSON.stringify([binding.actor, binding.instruction, slot]);
      const first = boundAt.get(key);
      if (first !== undefined) {
        problems.push(
          `${where}.accounts.${slot}: genesis.bindings[${first}] already binds \`${slot}\` for \`${binding.actor}\`'s \`${binding.instruction}\`; give each actor's slot one account`
        );
      } else boundAt.set(key, index);
    }
    if (!scope.actors.has(binding.actor)) problems.push(`${where}.actor: \`${binding.actor}\` is not a [[genesis.actors]] id`);
    if (!Object.prototype.hasOwnProperty.call(adapter.instructions, binding.instruction)) {
      problems.push(`${where}.instruction: \`${binding.instruction}\` is not under [instructions]`);
    }
    for (const [slot, address] of Object.entries(binding.accounts)) {
      checkAddress(address, `${where}.accounts.${slot}`, undefined, scope, problems);
    }
  });
  return problems;
}

function checkIdentity(
  value: string,
  where: string,
  forEach: string[] | undefined,
  scope: Scope,
  problems: string[],
  options: { signer?: boolean } = {}
): void {
  if (value === "admin" || scope.actors.has(value)) return;
  if (value === "$actor") {
    if (!forEach) problems.push(`${where}: \`$actor\` is only meaningful in a step or fixture with for_each`);
    return;
  }
  if (/^fresh:(shared:)?[A-Za-z_][A-Za-z0-9_]*$/.test(value)) return;
  problems.push(
    `${where}: \`${value}\` is not an identity: use \`admin\`, an actor id, \`$actor\` or \`fresh:<name>\`${options.signer ? "; a signer must be one of these, as only they have keypairs" : ""}`
  );
}

function checkAddress(
  value: GenesisAddress,
  where: string,
  forEach: string[] | undefined,
  scope: Scope,
  problems: string[],
  currentStep?: string
): void {
  if (typeof value !== "string") return;
  if (value.startsWith("@")) checkReference(value, where, forEach, scope, problems, currentStep);
  else checkIdentity(value, where, forEach, scope, problems);
}

function checkReference(
  value: string,
  where: string,
  forEach: string[] | undefined,
  scope: Scope,
  problems: string[],
  currentStep?: string
): void {
  const reference = parseGenesisReference(value);
  if (!reference) {
    problems.push(`${where}: \`${value}\` is not \`@<name>\`, \`@<name>[<actor>]\` or \`@<step>.<account>\``);
    return;
  }
  const output = reference.name === currentStep ? { kind: "step" as const, forEach } : scope.outputs.get(reference.name);
  if (!output) {
    problems.push(`${where}: \`@${reference.name}\` is not a fixture or an earlier step`);
    return;
  }
  if (output.kind === "step" && !reference.slot) {
    problems.push(`${where}: a step has one output per account; write \`@${reference.name}.<account>\``);
  }
  if (output.kind !== "step" && reference.slot) {
    problems.push(`${where}: fixture \`${reference.name}\` is one account; drop \`.${reference.slot}\``);
  }
  checkRepetition(reference.name, reference.actor, output.forEach, where, forEach, problems);
}

function checkValueRef(value: string, where: string, forEach: string[] | undefined, scope: Scope, problems: string[]): void {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[(\$actor|[A-Za-z_][A-Za-z0-9_]*)\])?$/.exec(value);
  const generated = match ? scope.generated.get(match[1]!) : undefined;
  if (!match || !generated) {
    problems.push(`${where}: \`{ ref = "${value}" }\` names no generated value of an earlier step`);
    return;
  }
  checkRepetition(match[1]!, match[2], generated.forEach, where, forEach, problems);
}

/** A repeated output is read for one actor: `[ana]`, or `[$actor]` inside a for_each it covers. */
function checkRepetition(
  name: string,
  actor: string | undefined,
  repeatedOver: string[] | undefined,
  where: string,
  forEach: string[] | undefined,
  problems: string[]
): void {
  if (!repeatedOver) {
    if (actor) problems.push(`${where}: \`${name}\` is not repeated per actor; drop \`[${actor}]\``);
    return;
  }
  if (!actor) {
    problems.push(`${where}: \`${name}\` is one per actor (${repeatedOver.join(", ")}); write \`${name}[<actor>]\``);
    return;
  }
  if (actor === "$actor") {
    const missing = (forEach ?? []).filter((each) => !repeatedOver.includes(each));
    if (!forEach) problems.push(`${where}: \`[$actor]\` is only meaningful in a step with for_each`);
    else if (missing.length > 0) problems.push(`${where}: \`${name}\` has none for ${missing.join(", ")}`);
    return;
  }
  if (!repeatedOver.includes(actor)) problems.push(`${where}: \`${name}\` has none for \`${actor}\``);
}

function names(record: Record<string, unknown>): string {
  const keys = Object.keys(record);
  return keys.length ? keys.map((key) => `\`${key}\``).join(", ") : "none";
}
