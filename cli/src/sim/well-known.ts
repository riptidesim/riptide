// Programs and sysvars every LiteSVM World loads, by the slot names IDLs and
// adapters use for them. A slot pinned to one of these addresses needs no
// snapshot and no genesis bytes. The program ids must match what LiteSVM
// loads (riptide-sim/tests/well_known_programs.rs checks the Rust side).

const SYSTEM = "11111111111111111111111111111111";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ASSOCIATED_TOKEN = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const RENT = "SysvarRent111111111111111111111111111111111";
const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const INSTRUCTIONS = "Sysvar1nstructions1111111111111111111111111";
const SLOT_HASHES = "SysvarS1otHashes111111111111111111111111111";
const STAKE_HISTORY = "SysvarStakeHistory1111111111111111111111111";

export const WELL_KNOWN_PUBKEYS: Readonly<Record<string, string>> = {
  system: SYSTEM,
  system_program: SYSTEM,
  spl_token: TOKEN,
  token: TOKEN,
  token_program: TOKEN,
  spl_token_2022: TOKEN_2022,
  token_2022: TOKEN_2022,
  token_2022_program: TOKEN_2022,
  associated_token: ASSOCIATED_TOKEN,
  associated_token_program: ASSOCIATED_TOKEN,
  ata: ASSOCIATED_TOKEN,
  rent: RENT,
  rent_sysvar: RENT,
  sysvar_rent: RENT,
  clock: CLOCK,
  clock_sysvar: CLOCK,
  sysvar_clock: CLOCK,
  instructions_sysvar: INSTRUCTIONS,
  sysvar_instructions: INSTRUCTIONS,
  slot_hashes: SLOT_HASHES,
  slot_hashes_sysvar: SLOT_HASHES,
  sysvar_slot_hashes: SLOT_HASHES,
  stake_history: STAKE_HISTORY,
  stake_history_sysvar: STAKE_HISTORY,
  sysvar_stake_history: STAKE_HISTORY
};

const WELL_KNOWN_ADDRESSES = new Set(Object.values(WELL_KNOWN_PUBKEYS));

/** The address of a well-known program or sysvar named `value`, if it is one. */
export function wellKnownPubkey(value: string): string | undefined {
  return WELL_KNOWN_PUBKEYS[value];
}

/** True when `address` is a program or sysvar every World already holds. */
export function isWellKnownAddress(address: string): boolean {
  return WELL_KNOWN_ADDRESSES.has(address);
}
