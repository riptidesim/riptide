// Which signer seats the generated sim fills with the persona actor.
//
// The executor signs every transaction as the actor alone, so a seat the actor
// fills is always satisfiable: the first signer seat, and any later one (a
// `payer`, a fee payer) that the IDL does not tie to stored state. A seat with
// a `has_one` relation must be the key the program stored (an admin, a
// manager), and a seat the adapter declares is a specific account; neither can
// be the actor; an optional later seat is left out. The executor, the setup-gap planner and the adapter lint all
// decide signer seats here, so they cannot disagree.

export interface SignerSeatAccount {
  signer?: boolean;
  relations?: readonly string[];
  optional?: boolean;
}

export function actorFillsSignerSeat(
  account: SignerSeatAccount,
  options: { firstSignerSeen: boolean; declaredByAdapter: boolean }
): boolean {
  if (account.signer !== true) return false;
  if (!options.firstSignerSeen) return true;
  return account.optional !== true && !options.declaredByAdapter && (account.relations ?? []).length === 0;
}
