// Persona-driven flows over the tick 0 the adapter's [genesis] recipe builds.
//
// This file is yours: `riptide sim generate` writes it once and never again.
// src/genesis.rs (the recipe) and src/executor.rs (personas and actions) are
// generated from the adapter on every generate.
#![allow(dead_code)]
use riptide_sim::anyhow::Result;
use riptide_sim::kernel::persona::{Agent, AgentObservation};
use riptide_sim::{ObservationBuilder, World};
use crate::executor::{declared_observations, drive_personas};
use crate::Simulation;

/// Runs once, after every recipe step and its checks: setup the recipe cannot
/// express (a clock, an oracle price). The recipe has already built the actors.
pub fn after_genesis(_sim: &mut Simulation) -> Result<()> {
    Ok(())
}

/// What each persona sees before it decides. `declared` already holds every
/// observation the adapter reads with `from = "<account>.<field>"`
/// (`[observations.vault_a] type = "uint", from = "vault.amount"`). Add any
/// other observation a trigger compares with `.observe(..)`; one that is
/// missing fails the flow, naming the key.
fn observe(_world: &mut World, _agent: &Agent, declared: ObservationBuilder) -> AgentObservation {
    declared.build()
}

/// One flow: every actor observes, decides and executes once. In the first one
/// nobody acts, so the checks judge the price move before anyone reacts.
pub fn guided_flow(sim: &mut Simulation) -> Result<()> {
    if !sim.world.iteration_metrics().contains_key("ben_debt") {
        record_state(sim);
        return Ok(());
    }
    let declared = declared_observations(sim);
    drive_personas(sim, move |world, agent| {
        let builder = declared(world, agent);
        observe(world, agent, builder)
    })?;
    record_state(sim);
    Ok(())
}

/// Ben's position and the pool's totals after each step, so a replay shows
/// what each transaction changed. The pool's metrics use the names the risk
/// surface reports for every price.
fn record_state(sim: &mut Simulation) {
    let ben = sim.accounts.position.agent(0);
    let pool = sim.accounts.pool.get("pool");
    let oracle = sim.accounts.oracle.get("oracle");
    for (metric, account, offset, width) in [
        ("ben_collateral", ben, 32, 8),
        ("ben_debt", ben, 40, 8),
        ("ben_liquidated", ben, 48, 1),
        ("bad_debt", pool, 81, 8),
    ] {
        if let Some(value) = sim.world.read_uint(&account, offset, width) {
            sim.world.record_metric(metric, value as f64);
        }
    }
    let mut read = |account, offset| sim.world.read_uint(account, offset, 8).unwrap_or(0) as f64;
    let deposits = read(&pool, 65) * read(&oracle, 33) / 1_000_000.0;
    let borrows = read(&pool, 73);
    sim.world.record_metric("tvl", deposits);
    sim.world.record_metric("available_liquidity", deposits - borrows);
    sim.world.record_metric("utilization", borrows / deposits);
}
