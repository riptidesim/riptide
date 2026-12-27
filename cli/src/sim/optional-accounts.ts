// What the sim sends for an optional account the adapter does not declare.
//
// Up to 0.13.0 that was the persona actor in a second signer seat and the
// default address anywhere else. Leaving the account out (Anchor's `None`) is
// what a program expects, but an existing adapter may rely on the actor there,
// so an instruction asks for it by having `account_entries`, `{}` included.

import { accountEntryFor, type Adapter } from "../schemas/adapter.js";
import type { GenericIdl, GenericInstructionAccount } from "./idl.js";
import { findIdlInstruction } from "./render-flows.js";
import { planInstructionResolution } from "./resolve-plan.js";
import { actorFillsSignerSeat } from "./signer-seats.js";
import { wellKnownPubkey } from "./well-known.js";

/** The IDL with each optional account marked `leftOut` where `adapter` leaves such accounts out. */
export function idlForAdapter(idl: GenericIdl, adapter: Pick<Adapter, "instructions">): GenericIdl {
  const leaving = new Set(
    Object.entries(adapter.instructions).flatMap(([name, mapping]) => (mapping.account_entries ? [findIdlInstruction(idl, name)] : []))
  );
  const leaveOut = (account: GenericInstructionAccount): GenericInstructionAccount =>
    account.mayBeNone ? { ...account, optional: true, leftOut: true } : account;
  return {
    ...idl,
    instructions: idl.instructions.map((instruction) => (leaving.has(instruction) ? { ...instruction, accounts: instruction.accounts.map(leaveOut) } : instruction))
  };
}

/** Optional accounts the adapter does not declare and the sim fills all the same, with what it sends. */
export function filledOptionalAccounts(idl: GenericIdl, adapter: Adapter): Array<{ instruction: string; slot: string; sent: string }> {
  return Object.entries(adapter.instructions).flatMap(([name, mapping]) => {
    const instruction = findIdlInstruction(idl, name);
    if (!instruction) return [];
    const free = planInstructionResolution(instruction, idl)?.free;
    const filled: Array<{ instruction: string; slot: string; sent: string }> = [];
    let firstSignerSeen = false;
    for (const account of instruction.accounts) {
      const declaredByAdapter = accountEntryFor(mapping, account.name) in adapter.accounts;
      const first = !firstSignerSeen;
      const actor = actorFillsSignerSeat(account, { firstSignerSeen, declaredByAdapter });
      if (actor) firstSignerSeen = true;
      if (!account.mayBeNone || account.leftOut || declaredByAdapter || (actor && first)) continue;
      if (account.address !== undefined || wellKnownPubkey(account.name) !== undefined || (free && !free.includes(account.name))) continue;
      filled.push({ instruction: name, slot: account.name, sent: actor ? "the persona actor" : "the default address" });
    }
    return filled;
  });
}
