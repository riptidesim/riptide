//! Guided Rust simulation API for project-owned Riptide flows.

extern crate self as riptide_sim;

pub mod accounts;
pub mod bootstrap;
pub mod dispatch;
mod files;
pub mod firing;
pub mod genesis;
pub mod kernel;
pub mod oracle;
pub mod reseat;
pub mod rng;
pub mod runner;
pub mod services;
pub mod spl;
pub mod tx_error;
pub mod world;

pub use accounts::AddressStorage;
pub use bootstrap::{
    BootstrapReport, CoverageConfig, ForkSnapshotReport, MetricsConfig, RegressionConfig,
    SimBootstrap, SimManifest,
};
pub use dispatch::{register_actor, ThirdPartyDispatch};
pub use firing::{FiringCheck, FiringCheckOutcome, FiringCheckReport, FiringResult, Violation};
pub use oracle::{
    crash_in_place as crash_pyth_price_in_place, pyth_receiver_program, PythPriceUpdate,
    PRICE_UPDATE_V2_LEN, PYTH_RECEIVER_PROGRAM,
};
pub use reseat::{
    check_semantics, check_semantics_step, eval_expr, require_account, run_expression_invariants,
    step_personas, AccountGone, AccountUnassigned, ActionExecutor, ContextBuilder,
    ObservationBuilder, PERSONA_ACTIONS_REFUSED, PERSONA_ACTIONS_SKIPPED, PERSONA_STEPS,
};
pub use rng::RiptideRng;
pub use runner::{run, FlowSpec, IntoSimResult, RiptideSimulation, RunnerConfig, SimulationRunner};
pub use services::Service;
pub use spl::{spl_mint_data, spl_token_2022_mint_data, spl_token_account_data};
pub use world::{
    InvariantStep, LoadedProgram, LoadedSnapshot, SkipCount, SkipReason, StepOutcome, TxOutcome,
    World, WorldTransactionBuilder,
};

pub use anyhow;
pub use borsh;
pub use riptide_sim_macros::*;
pub use solana_account;
pub use solana_sdk;
pub use solana_transaction;
