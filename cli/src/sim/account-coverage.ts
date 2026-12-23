// Which IDL instruction accounts the generated sim fills without an adapter
// `[accounts]` binding.
//
// `riptide init` maps an instruction only when every account is covered, and
// the adapter lint fails one that is not, so both ask this module, which
// follows what the generated executor does (render-flows.ts):
//   - optional accounts and accounts with a fixed IDL address;
//   - well-known programs and sysvars;
//   - every signer seat: the persona actor fills what it can, and `sim
//     generate` reports the rest as `additional_signer` setup gaps, which no
//     binding would fix since a declared account cannot sign;
//   - accounts the instruction's `resolve` derives from the IDL (PDA seeds,
//     `has_one` relations).

import { GenericIdlSchema, type GenericIdl } from "./idl.js";
import { planInstructionResolution } from "./resolve-plan.js";
import { wellKnownPubkey } from "./well-known.js";

export interface CoverageAccount {
  name: string;
  signer?: boolean;
  optional?: boolean;
  address?: string;
}

/** Per IDL instruction name, the accounts its generated `resolve` derives. */
export type DerivedAccounts = ReadonlyMap<string, ReadonlySet<string>>;

export function accountCoveredWithoutBinding(account: CoverageAccount, derived: ReadonlySet<string>): boolean {
  if (account.optional === true || account.signer === true) return true;
  if (account.address !== undefined && account.address.trim().length > 0) return true;
  if (wellKnownPubkey(account.name) !== undefined) return true;
  return derived.has(account.name);
}

export function derivedAccountsByInstruction(idl: GenericIdl): Map<string, Set<string>> {
  const derived = new Map<string, Set<string>>();
  for (const instruction of idl.instructions) {
    const plan = planInstructionResolution(instruction, idl);
    if (!plan) continue;
    derived.set(
      instruction.name,
      new Set(instruction.accounts.map((account) => account.name).filter((name) => !plan.free.includes(name)))
    );
  }
  return derived;
}

/** As above, from raw IDL JSON; empty when the sim could not read the IDL. */
export function derivedAccountsFromRawIdl(raw: unknown): Map<string, Set<string>> {
  const parsed = GenericIdlSchema.safeParse(raw);
  return parsed.success ? derivedAccountsByInstruction(parsed.data) : new Map();
}
