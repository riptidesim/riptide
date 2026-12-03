//! A `World` loads and runs a program built as sBPF v3, the format mainnet takes. LiteSVM before 0.18 (Agave 3.0 and
//! older) refuses the final v3 format at load, so a guided sim could not run a mainnet build of its target program.

use std::path::Path;

use riptide_sim::solana_sdk::{instruction::Instruction, pubkey::Pubkey};
use riptide_sim::World;

#[test]
fn a_world_loads_and_runs_an_sbpf_v3_program() {
    let so = Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/programs/sbpf_v3_noop.so");
    let elf = std::fs::read(&so).expect("fixture exists");
    // e_flags 3: the ELF declares sBPF v3.
    assert_eq!(u32::from_le_bytes(elf[48..52].try_into().unwrap()), 3);

    let program_id = Pubkey::new_unique();
    let mut world = World::new(program_id);
    world
        .add_program_from_so(program_id, &so)
        .expect("World loads an sBPF v3 program");

    let admin = world.admin_pubkey();
    let outcome = world
        .transaction()
        .label("noop")
        .instruction(Instruction {
            program_id,
            accounts: vec![],
            data: vec![],
        })
        .signer(admin)
        .expect_success()
        .send()
        .expect("the v3 program runs");
    assert!(outcome.ok, "{outcome:?}");
}
