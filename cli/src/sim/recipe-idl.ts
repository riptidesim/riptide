// The `[genesis]` recipe checked against the program's IDL: each step names an
// instruction the program exposes, binds exactly its signer seats, names only
// its accounts and args, gives every arg a value its type holds, and reads
// step outputs by account names that instruction has.
import { decodeBase58 } from "./manifest.js";
import { definedTypeOf, type GenericIdl, type GenericInstruction, type GenericTypeRef } from "./idl.js";
import { argRustType, findIdlInstruction, isNumericRustType } from "./render-flows.js";
import { genesisLeaves, parseGenesisReference, type Genesis, type GenesisArg } from "../schemas/genesis.js";

export function recipeIdlProblems(
  genesis: Genesis,
  instructions: Record<string, unknown>,
  idl: GenericIdl
): string[] {
  const problems: string[] = [];
  const stepInstruction = new Map<string, GenericInstruction>();
  const generatedKind = new Map<string, "pubkey" | "u64">();

  /** A `@step.account` reference must name an account of that step's instruction. */
  const checkSlotReference = (value: unknown, where: string) => {
    if (typeof value !== "string" || !value.startsWith("@")) return;
    const reference = parseGenesisReference(value);
    if (!reference?.slot) return;
    const instruction = stepInstruction.get(reference.name);
    if (instruction && !instruction.accounts.some((account) => account.name === reference.slot)) {
      problems.push(
        `${where}: \`${instruction.name}\` has no account \`${reference.slot}\` (it has ${accountNames(instruction)})`
      );
    }
  };

  genesis.steps.forEach((step, index) => {
    const where = `genesis.steps[${index}] (\`${step.id}\`)`;
    const instruction = findIdlInstruction(idl, step.instruction);
    if (!instruction) {
      problems.push(`${where}.instruction: the IDL has no instruction \`${step.instruction}\``);
      return;
    }
    stepInstruction.set(step.id, instruction);

    const composite = instruction.accounts.filter((account) => account.composite).map((account) => account.name);
    if (composite.length > 0) {
      problems.push(`${where}: \`${instruction.name}\` takes nested account groups (${composite.join(", ")}), which a recipe cannot bind yet`);
    }

    const seats = instruction.accounts.filter((account) => account.signer);
    for (const seat of seats) {
      if (!Object.prototype.hasOwnProperty.call(step.signers, seat.name) && !seat.optional) {
        problems.push(`${where}.signers: signer seat \`${seat.name}\` is not bound; every seat is bound, nothing is filled in`);
      }
    }
    for (const name of Object.keys(step.signers)) {
      const account = instruction.accounts.find((candidate) => candidate.name === name);
      if (!account) {
        problems.push(`${where}.signers.${name}: \`${instruction.name}\` has no account \`${name}\` (it has ${accountNames(instruction)})`);
      } else if (!account.signer) {
        problems.push(`${where}.signers.${name}: \`${name}\` is not a signer of \`${instruction.name}\`; bind it under accounts`);
      }
    }
    for (const name of Object.keys(step.accounts)) {
      const account = instruction.accounts.find((candidate) => candidate.name === name);
      if (!account) {
        problems.push(`${where}.accounts.${name}: \`${instruction.name}\` has no account \`${name}\` (it has ${accountNames(instruction)})`);
      } else if (account.signer) {
        problems.push(`${where}.accounts.${name}: \`${name}\` signs \`${instruction.name}\`; bind it under signers`);
      }
      checkSlotReference(step.accounts[name], `${where}.accounts.${name}`);
    }

    const argSets: Array<[string, Record<string, GenesisArg>]> = [
      [`${where}.args`, step.args],
      ...Object.entries(step.args_for).map(([actor, args]): [string, Record<string, GenesisArg>] => [`${where}.args_for.${actor}`, args])
    ];
    for (const [at, args] of argSets) {
      for (const [name, value] of Object.entries(args)) {
        const arg = instruction.args.find((candidate) => candidate.name === name);
        if (!arg) {
          problems.push(`${at}.${name}: \`${instruction.name}\` has no arg \`${name}\` (it has ${argNames(instruction)})`);
          continue;
        }
        for (const problem of argValueProblems(value, arg.type, generatedKind, idl)) {
          problems.push(`${at}.${name}${problem.path}: ${problem.message}`);
        }
      }
    }
    // No invented economic values: every arg is given, for every actor the step runs as.
    for (const arg of instruction.args) {
      if (Object.prototype.hasOwnProperty.call(step.args, arg.name)) continue;
      const without = (step.for_each ?? [undefined]).filter(
        (actor) => actor === undefined || !Object.prototype.hasOwnProperty.call(step.args_for[actor] ?? {}, arg.name)
      );
      if (without.length > 0) {
        problems.push(
          `${where}.args: \`${arg.name}\` is not given${without[0] === undefined ? "" : ` for ${without.join(", ")}`}; the recipe sets every arg`
        );
      }
    }
    for (const [, args] of argSets) {
      for (const [name, whole] of Object.entries(args)) {
        for (const { value } of genesisLeaves(whole, name)) {
          if (typeof value === "object" && "gen" in value) generatedKind.set(value.name, value.gen);
        }
      }
    }

    step.remaining.forEach((entry, remainingIndex) => checkSlotReference(entry.account, `${where}.remaining[${remainingIndex}].account`));
    step.expect.forEach((expectation, expectIndex) => {
      const at = `${where}.expect[${expectIndex}]`;
      checkSlotReference(expectation.account, `${at}.account`);
      checkSlotReference(expectation.mint, `${at}.mint`);
      checkSlotReference(expectation.authority, `${at}.authority`);
      for (const key of ["amount", "amount_gt"] as const) {
        const value = expectation[key];
        if (value !== undefined) {
          const problem = integerProblem(value, "u64");
          if (problem) problems.push(`${at}.${key}: ${problem}`);
        }
      }
    });
  });

  genesis.fixtures.forEach((fixture, index) => {
    if (fixture.kind !== "token_account") return;
    const problem = typeof fixture.amount === "object" ? undefined : integerProblem(fixture.amount, "u64");
    if (problem) problems.push(`genesis.fixtures[${index}] (\`${fixture.id}\`).amount: ${problem}`);
  });

  genesis.exports.forEach((entry, index) => checkSlotReference(entry.from, `genesis.exports[${index}].from`));

  genesis.bindings.forEach((binding, index) => {
    const where = `genesis.bindings[${index}]`;
    if (!Object.prototype.hasOwnProperty.call(instructions, binding.instruction)) return;
    const instruction = findIdlInstruction(idl, binding.instruction);
    if (!instruction) return;
    for (const [name, address] of Object.entries(binding.accounts)) {
      const account = instruction.accounts.find((candidate) => candidate.name === name);
      if (!account) {
        problems.push(`${where}.accounts.${name}: \`${instruction.name}\` has no account \`${name}\` (it has ${accountNames(instruction)})`);
      } else if (account.signer) {
        problems.push(`${where}.accounts.${name}: \`${name}\` is a signer seat of \`${instruction.name}\`, which the acting actor fills; a binding cannot sign for it`);
      }
      checkSlotReference(address, `${where}.accounts.${name}`);
    }
  });
  return problems;
}

/**
 * Why `value` cannot be a value of IDL type `type`, each at its path below
 * the arg (`.ltv_bps`, `[2]`). A struct is a table of every field, an array
 * a list of its length, a vec any list, an enum the name of a variant with
 * no fields; the value is read by its type, so a struct field named `ref` is
 * a field.
 */
function argValueProblems(
  value: GenesisArg,
  type: GenericTypeRef,
  generatedKind: Map<string, "pubkey" | "u64">,
  idl: GenericIdl
): Array<{ path: string; message: string }> {
  const at = (path: string, message: string) => [{ path, message }];
  const table = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, GenesisArg>) : undefined;
  if (typeof type === "object" && type !== null) {
    if ("defined" in type) {
      const defined = definedTypeOf(idl, type);
      if (!defined) return at("", `the arg's IDL type ${JSON.stringify(type)} has no definition in the IDL's types`);
      const { name, type: definition } = defined;
      if (definition.kind === "struct") {
        const fields = definition.fields.map((field) => `\`${field.name}\``).join(", ");
        if (!table) return at("", `is ${JSON.stringify(value)}, but \`${name}\` is a struct: give a table of its fields (${fields})`);
        const found: Array<{ path: string; message: string }> = [];
        for (const field of definition.fields) {
          if (!Object.hasOwn(table, field.name)) {
            found.push({ path: `.${field.name}`, message: `is not given; the recipe sets every field of \`${name}\`` });
            continue;
          }
          for (const problem of argValueProblems(table[field.name]!, field.type, generatedKind, idl)) {
            found.push({ path: `.${field.name}${problem.path}`, message: problem.message });
          }
        }
        for (const key of Object.keys(table)) {
          if (!definition.fields.some((field) => field.name === key)) {
            found.push({ path: `.${key}`, message: `\`${name}\` has no field \`${key}\` (it has ${fields})` });
          }
        }
        return found;
      }
      if (definition.kind === "enum") {
        const units = definition.variants.filter((variant) => variant.fields.length === 0).map((variant) => variant.name);
        if (typeof value === "string" && units.includes(value)) return [];
        if (typeof value === "string" && definition.variants.some((variant) => variant.name === value)) {
          return at("", `variant \`${value}\` of \`${name}\` carries fields, which a recipe cannot give yet`);
        }
        return at("", `is ${JSON.stringify(value)}, not a variant of \`${name}\` (${units.map((unit) => `"${unit}"`).join(", ")})`);
      }
      return at("", `the arg's IDL type \`${name}\` is a ${definition.kind}, which a recipe cannot give yet`);
    }
    if ("array" in type || "vec" in type) {
      const [inner, length] = "array" in type ? type.array : [type.vec, undefined];
      if (!Array.isArray(value)) return at("", `is ${JSON.stringify(value)}, not a list`);
      if (length !== undefined && value.length !== length) return at("", `has ${value.length} entries; the IDL type holds exactly ${length}`);
      return value.flatMap((entry, index) =>
        argValueProblems(entry, inner, generatedKind, idl).map((problem) => ({ path: `[${index}]${problem.path}`, message: problem.message }))
      );
    }
    return at("", `the arg's IDL type is ${JSON.stringify(type)}, which a recipe cannot give yet`);
  }
  if (type === "bytes") return at("", "the arg's IDL type is bytes, which a recipe cannot give yet");
  if (Array.isArray(value) || (table && !isLeafObject(table))) {
    return at("", `is ${Array.isArray(value) ? "a list" : "a table"}, but the IDL type is ${type}`);
  }
  const problem = scalarProblem(value, type, generatedKind);
  return problem ? at("", problem) : [];
}

function isLeafObject(value: Record<string, GenesisArg>): boolean {
  return "sweep" in value || "gen" in value || "ref" in value;
}

/** Why `value` cannot be a value of the scalar IDL type `type`, if it cannot. */
function scalarProblem(
  value: GenesisArg,
  type: string,
  generatedKind: Map<string, "pubkey" | "u64">
): string | undefined {
  const ty = argRustType(type);
  if (typeof value === "object" && "sweep" in value) {
    return isNumericRustType(ty) && ty.startsWith("u") ? undefined : `a swept value is an unsigned integer, so it cannot give the IDL type ${type}`;
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const leaf = value as { gen?: "pubkey" | "u64"; ref?: string };
    const kind = leaf.gen ?? generatedKind.get(String(leaf.ref).replace(/\[.*\]$/, ""));
    const wants = ty === "Pubkey" ? "pubkey" : ty === "u64" ? "u64" : undefined;
    if (kind !== undefined && kind !== wants) {
      return `a generated ${kind} does not fit the IDL type ${type}${wants ? `; use \`gen = "${wants}"\`` : ""}`;
    }
    return undefined;
  }
  if (ty === "bool") return typeof value === "boolean" ? undefined : `is ${JSON.stringify(value)}, not true or false`;
  if (ty === "Pubkey") {
    const bytes = typeof value === "string" ? decodeBase58(value) : null;
    return bytes && bytes.length === 32 ? undefined : `is ${JSON.stringify(value)}, not a base58 address of 32 bytes`;
  }
  if (ty === "String") return typeof value === "string" ? undefined : `is ${JSON.stringify(value)}, not a string`;
  if (isNumericRustType(ty)) return integerProblem(value, ty);
  return `the arg's IDL type is ${type}, which a recipe cannot give yet`;
}

/** Why `value` is not an exact integer of Rust type `ty`, if it is not. */
function integerProblem(value: unknown, ty: string): string | undefined {
  const exact =
    typeof value === "number" ? BigInt(value) : typeof value === "string" && /^-?\d+$/.test(value) ? BigInt(value) : null;
  if (exact === null) return `is ${JSON.stringify(value)}, not an integer (write one above 9007199254740991 as a decimal string)`;
  const bits = BigInt(Number(ty.slice(1)));
  const [min, max] = ty.startsWith("u") ? [0n, (1n << bits) - 1n] : [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n];
  return exact < min || exact > max ? `${exact} does not fit ${ty} (${min} to ${max})` : undefined;
}

function accountNames(instruction: GenericInstruction): string {
  return instruction.accounts.map((account) => account.name).join(", ") || "none";
}

function argNames(instruction: GenericInstruction): string {
  return instruction.args.map((arg) => arg.name).join(", ") || "none";
}
