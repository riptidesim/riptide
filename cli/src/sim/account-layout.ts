// Byte layouts of an IDL's accounts: where each field sits, how wide it is and
// its scalar type. The one calculator every generated file that reads account
// bytes uses, for both IDL shapes: Anchor 1.x (fields under `types`, the
// account's own discriminator) and the legacy shape (fields on the account).

import type { GenericArg, GenericIdl, GenericTypeRef } from "./idl.js";

const DEFAULT_DISCRIMINATOR_BYTES = 8;
const MAX_TYPE_DEPTH = 8;

export interface FieldLayout {
  offset: number;
  size: number;
  /** The IDL type name: a scalar (`u16`, `pubkey`) or, for a composite, the defined type's name. */
  type: string;
}

export class AccountLayouts {
  private readonly accounts = new Map<string, { name: string; discriminator: number; fields: GenericArg[] }>();
  private readonly definedFields = new Map<string, GenericArg[]>();

  constructor(idl: GenericIdl) {
    for (const typeDef of idl.types) {
      this.definedFields.set(typeDef.name, typeDef.type?.fields.length ? typeDef.type.fields : typeDef.fields);
    }
    for (const account of idl.accounts) {
      const fields =
        account.fields.length > 0
          ? account.fields
          : (account.type?.fields ?? this.definedFields.get(account.name) ?? []);
      this.accounts.set(normalizeName(account.name), {
        name: account.name,
        discriminator: account.discriminator?.length ?? DEFAULT_DISCRIMINATOR_BYTES,
        fields
      });
    }
  }

  /** The IDL account type `name` refers to (`pool_state`, `PoolState`), if any. */
  accountType(name: string): string | undefined {
    return this.accounts.get(normalizeName(name))?.name;
  }

  /**
   * Where `field` sits in accounts of type `account`; undefined when the type
   * or field is unknown or a variable-length field precedes it.
   */
  field(account: string, field: string): FieldLayout | undefined {
    const type = this.accounts.get(normalizeName(account));
    if (!type) return undefined;
    const target = normalizeName(field);
    let offset = type.discriminator;
    for (const candidate of type.fields) {
      const size = this.size(candidate.type, 0);
      if (normalizeName(candidate.name) === target) {
        return size === undefined ? undefined : { offset, size, type: typeName(candidate.type) };
      }
      if (size === undefined) return undefined;
      offset += size;
    }
    return undefined;
  }

  private size(type: GenericTypeRef, depth: number): number | undefined {
    if (depth > MAX_TYPE_DEPTH) return undefined;
    if (typeof type === "string") return scalarSize(type);
    if ("array" in type) {
      const element = this.size(type.array[0], depth + 1);
      return element === undefined ? undefined : element * type.array[1];
    }
    if ("defined" in type) {
      const fields = this.definedFields.get(definedName(type.defined));
      if (!fields || fields.length === 0) return undefined;
      let total = 0;
      for (const field of fields) {
        const size = this.size(field.type, depth + 1);
        if (size === undefined) return undefined;
        total += size;
      }
      return total;
    }
    return undefined;
  }
}

export function scalarSize(type: string): number | undefined {
  if (type === "pubkey" || type === "publicKey") return 32;
  if (type === "bool" || type === "u8" || type === "i8") return 1;
  const match = /^[ui](16|32|64|128)$/.exec(type);
  if (match) return Number(match[1]) / 8;
  if (type === "f32") return 4;
  if (type === "f64") return 8;
  return undefined;
}

export function normalizeName(value: string): string {
  return value.replace(/[_-]/g, "").toLowerCase();
}

function typeName(type: GenericTypeRef): string {
  if (typeof type === "string") return type;
  if ("defined" in type) return definedName(type.defined);
  return "array";
}

function definedName(defined: string | { name: string }): string {
  return typeof defined === "string" ? defined : defined.name;
}
