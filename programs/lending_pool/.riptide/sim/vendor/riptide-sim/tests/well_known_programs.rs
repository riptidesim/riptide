//! The program ids riptide-sim's SPL helpers write as account owners must be
//! programs a fresh World actually loads; an owner that is not loaded makes
//! every token instruction against the account fail.

use riptide_sim::solana_sdk::pubkey::Pubkey;
use riptide_sim::spl::{associated_token_program_id, token_2022_program_id, token_program_id};
use riptide_sim::World;

#[test]
fn spl_helper_program_ids_are_loaded_in_a_fresh_world() {
    let world = World::new(Pubkey::new_unique());
    for (name, id) in [
        ("token", token_program_id()),
        ("token-2022", token_2022_program_id()),
        ("associated-token", associated_token_program_id()),
    ] {
        let account = world
            .get_account(&id)
            .unwrap_or_else(|| panic!("{name} program {id} is not loaded in a fresh World"));
        assert!(account.executable, "{name} program {id} is not executable");
    }
}
