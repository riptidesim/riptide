// Your invariants, judged once per iteration from the on-chain state the
// last flow leaves: `check` runs at the end of the run, not between flows. To
// hold a value across flows (a share price that must never fall, an actor's
// starting holdings), record it as a metric in `guided_flow`, such as the
// highest share price seen so far, and compare the end state with it here;
// that is also what the Firing Check can fire. This file is yours:
// `riptide sim generate` writes it once and never again. The adapter's
// [semantics] invariants and its family's Floor Invariants run first, from the
// generated semantics.rs. Fire one of yours with
// `sim.world.record_invariant_fire("<id>")`.

use crate::Simulation;

pub fn check(sim: &mut Simulation) -> riptide_sim::anyhow::Result<()> {
    crate::semantics::check(sim)?;
    Ok(())
}
