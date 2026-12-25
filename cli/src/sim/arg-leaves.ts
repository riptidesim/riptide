// The values an instruction's args are made of. An args struct is given field
// by field, so an adapter names a field by its path (`args.amount_in`), and
// every reader of `[instructions].<name>.amount` and `.args` lists paths here.

import { GenericIdlSchema, definedTypeOf, type GenericArg, type GenericIdl, type GenericTypeRef } from "./idl.js";

export interface ArgLeaf {
  /** Dotted from the arg's own name; just that name when it is no struct. */
  path: string;
  type: GenericTypeRef;
}

const MAX_DEPTH = 8;

/** The fields of the struct `type` names, or undefined when it is given as one value. */
export function structFields(type: GenericTypeRef, idl: Pick<GenericIdl, "types">): GenericArg[] | undefined {
  const defined = definedTypeOf(idl, type);
  return defined?.type.kind === "struct" && defined.type.fields.length > 0 ? defined.type.fields : undefined;
}

export function argLeaves(args: readonly GenericArg[], idl: Pick<GenericIdl, "types">, prefix = "", depth = 0): ArgLeaf[] {
  return args.flatMap((arg) => {
    const path = `${prefix}${arg.name}`;
    const fields = depth < MAX_DEPTH ? structFields(arg.type, idl) : undefined;
    return fields ? argLeaves(fields, idl, `${path}.`, depth + 1) : [{ path, type: arg.type }];
  });
}

/** Per instruction name, its leaves; empty when the sim could not read the IDL. */
export function argLeavesFromRawIdl(raw: unknown): Map<string, ArgLeaf[]> {
  const parsed = GenericIdlSchema.safeParse(raw);
  if (!parsed.success) return new Map();
  return new Map(parsed.data.instructions.map((instruction) => [instruction.name, argLeaves(instruction.args, parsed.data)]));
}
