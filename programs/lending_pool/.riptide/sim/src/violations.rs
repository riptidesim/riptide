// The violation each invariant's Firing Check injects:
// `riptide sim run --firing-check` applies it at the end of one seed and
// reports whether the invariant fired. This file is yours: `riptide sim generate` writes it once
// and never again. The adapter's semantic and Floor Invariants come first,
// from the generated semantics.rs. Add one entry per invariant of yours:
//
//     let mut checks = crate::semantics::firing_checks(sim);
//     checks.push(FiringCheck::new(
//         "vault_covers_contributions",
//         Violation::custom("empty the vault", move |world| { /* ... */ Ok(()) }),
//     ));
//     checks
//
// To inject a different violation for a generated entry, drop it first:
// `checks.retain(|check| check.invariant != "<id>")`.

use riptide_sim::{FiringCheck, Violation};

use crate::Simulation;

pub fn declare(sim: &mut Simulation) -> Vec<FiringCheck> {
    let pool = sim.accounts.pool.get("pool");
    let mut checks = crate::semantics::firing_checks(sim);
    // The generated violation zeroes bad_debt, which is what this invariant wants.
    checks.retain(|check| check.invariant != "no_bad_debt");
    checks.push(FiringCheck::new(
        "no_bad_debt",
        Violation::custom("record 1 unit of bad debt on the pool", move |world| {
            world.mutate_account(&pool, |account| account.data[81] = 1)
        }),
    ));
    checks
}
