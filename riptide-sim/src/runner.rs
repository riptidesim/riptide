// Adapted from Trident (MIT) — https://github.com/Ackee-Blockchain/trident

use std::{
    any::Any,
    cell::Cell,
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::ExitCode,
    str::FromStr,
};

use anyhow::{anyhow, Result};
use clap::Parser;
use serde::Serialize;
use solana_sdk::pubkey::Pubkey;

use crate::{
    files::write_whole,
    firing::{FiringCheck, FiringCheckOutcome, FiringCheckReport, FiringResult},
    rng::{seed_from_hex, seed_to_hex},
    world::{LoadedProgram, LoadedSnapshot},
    TxOutcome, World,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FlowSpec {
    pub name: &'static str,
    pub weight: u64,
}

pub trait IntoSimResult {
    fn into_sim_result(self) -> Result<()>;
}

impl IntoSimResult for () {
    fn into_sim_result(self) -> Result<()> {
        Ok(())
    }
}

impl IntoSimResult for Result<()> {
    fn into_sim_result(self) -> Result<()> {
        self
    }
}

pub trait RiptideSimulation: Default {
    fn world(&mut self) -> &mut World;
    fn __riptide_init(&mut self) -> Result<()>;
    fn __riptide_dispatch_flow(&mut self, idx: usize) -> Result<()>;
    fn __riptide_end(&mut self) -> Result<()>;
    fn __riptide_flow_table() -> &'static [FlowSpec];

    /// The violation each invariant's Firing Check injects, declared by a
    /// `#[violations]` method. Read after init and the flows, so declarations
    /// can name accounts the sim created.
    fn __riptide_violations(&mut self) -> Vec<FiringCheck> {
        Vec::new()
    }

    /// Judge the invariants checked after every flow step, declared by a
    /// `#[check]` method, once flow `step` and the services after it have run.
    fn __riptide_check_step(&mut self, _step: u64) -> Result<()> {
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunnerConfig {
    pub iterations: u64,
    pub flows_per_iteration: u64,
    pub seed: [u8; 32],
    pub debug: bool,
    pub out_dir: Option<PathBuf>,
    /// When set, the runner sweeps one or more named parameters across their
    /// declared values, running the cross-product of every axis with
    /// `seeds_per_value` seed replicates per coordinate. Each iteration's full
    /// coordinate (one value per axis) is injected into the World (readable via
    /// `sweep_value`) and recorded into the artifact. In sweep mode the loop
    /// does NOT stop at the first failing iteration — failing cells are the
    /// signal a risk surface needs.
    pub sweep: Option<SweepConfig>,
}

/// A single swept axis: a named parameter and the discrete values it takes.
/// The declared value order is canonical (it is the axis order downstream).
#[derive(Debug, Clone, PartialEq)]
pub struct SweepAxis {
    pub name: String,
    pub values: Vec<f64>,
}

impl Eq for SweepAxis {}

/// A multi-axis parameter sweep for guided-sim risk-surface generation. The
/// runner runs the cross-product of every axis's values, with
/// `seeds_per_value` seed replicates per cross-product coordinate. A
/// single-axis sweep (one axis) is the degenerate case and runs
/// byte-identically to a linear single-parameter sweep.
///
/// Manifest shape (parsed CLI-side and forwarded as one `--sweep name=v1,v2`
/// flag per axis): a single axis stays the flat form
///
/// ```toml
/// [sim.sweep]
/// name = "rate_shock_bps"
/// values = [0, 100, 300, 500]
/// seeds_per_value = 3
/// ```
///
/// and multiple axes use an array-of-tables under the shared block, keeping
/// the one shared `seeds_per_value`:
///
/// ```toml
/// [sim.sweep]
/// seeds_per_value = 3
/// [[sim.sweep.axes]]
/// name = "rate_shock_bps"
/// values = [0, 100, 300, 500]
/// [[sim.sweep.axes]]
/// name = "collateral_ratio"
/// values = [1.2, 1.5, 2.0]
/// ```
#[derive(Debug, Clone, PartialEq)]
pub struct SweepConfig {
    pub axes: Vec<SweepAxis>,
    pub seeds_per_value: u64,
}

impl Eq for SweepConfig {}

impl SweepConfig {
    /// Build a single-axis sweep — the degenerate cross-product with one axis.
    pub fn single(name: impl Into<String>, values: Vec<f64>, seeds_per_value: u64) -> Self {
        Self {
            axes: vec![SweepAxis {
                name: name.into(),
                values,
            }],
            seeds_per_value,
        }
    }

    /// Total iterations this sweep expands to: one per (cross-product
    /// coordinate, seed replicate). The coordinate count is the product of
    /// every axis's value count.
    pub fn total_iterations(&self) -> u64 {
        let coordinates = self.axes.iter().fold(1u64, |acc, axis| {
            acc.saturating_mul(axis.values.len() as u64)
        });
        coordinates.saturating_mul(self.seeds_per_value.max(1))
    }

    /// The full coordinate (one value per axis, in declared order) active for a
    /// given global iteration index.
    ///
    /// The seed replicate is the innermost (fastest-varying) dimension and the
    /// last declared axis varies fastest among the axes, so a single-axis sweep
    /// yields exactly the same value sequence as a linear sweep: value 0's
    /// replicates, then value 1's, and so on.
    fn coordinate_for(&self, iteration: u64) -> Vec<(&str, f64)> {
        let per_value = self.seeds_per_value.max(1);
        let mut coordinate_index = iteration / per_value;
        let mut indices = vec![0usize; self.axes.len()];
        // Mixed-radix decode: peel the fastest-varying (last) axis first so
        // axis 0 is the outermost dimension.
        for (axis_index, axis) in self.axes.iter().enumerate().rev() {
            let len = (axis.values.len() as u64).max(1);
            indices[axis_index] = (coordinate_index % len) as usize;
            coordinate_index /= len;
        }
        self.axes
            .iter()
            .zip(&indices)
            .map(|(axis, &index)| {
                let clamped = index.min(axis.values.len().saturating_sub(1));
                (axis.name.as_str(), axis.values[clamped])
            })
            .collect()
    }
}

impl Default for RunnerConfig {
    fn default() -> Self {
        Self {
            iterations: 1,
            flows_per_iteration: 1,
            seed: [0x52; 32],
            debug: false,
            out_dir: None,
            sweep: None,
        }
    }
}

pub struct SimulationRunner<T: RiptideSimulation> {
    config: RunnerConfig,
    replay_flow_sequence: Option<Vec<usize>>,
    _marker: std::marker::PhantomData<T>,
}

impl<T: RiptideSimulation> SimulationRunner<T> {
    pub fn new(config: RunnerConfig) -> Self {
        Self {
            config,
            replay_flow_sequence: None,
            _marker: std::marker::PhantomData,
        }
    }

    #[allow(dead_code)]
    pub(crate) fn new_with_replay_flow_sequence(
        config: RunnerConfig,
        replay_flow_sequence: impl Into<Vec<usize>>,
    ) -> Self {
        Self {
            config,
            replay_flow_sequence: Some(replay_flow_sequence.into()),
            _marker: std::marker::PhantomData,
        }
    }

    pub fn run(&self) -> Result<()> {
        let mut artifact = GuidedSimRunArtifact::new(&self.config);
        let mut first_error: Option<String> = None;
        let mut programs: BTreeMap<String, LoadedProgram> = BTreeMap::new();
        let mut snapshots: BTreeMap<String, LoadedSnapshot> = BTreeMap::new();
        let mut program_changed = false;
        let mut metrics_artifact_filename: Option<PathBuf> = None;

        let sweeping = self.config.sweep.is_some();
        let iterations = match &self.config.sweep {
            Some(sweep) => sweep.total_iterations(),
            None => self.config.iterations,
        };

        for iteration in 0..iterations {
            let seed = iteration_seed(self.config.seed, iteration);
            let sweep_point = self
                .config
                .sweep
                .as_ref()
                .map(|sweep| sweep.coordinate_for(iteration));
            eprintln!(
                "riptide sim iteration={} seed={}",
                iteration,
                seed_to_hex(&seed)
            );
            let coordinate = sweep_point
                .iter()
                .flatten()
                .map(|(name, value)| format!(" at {name}={value}"))
                .collect::<String>();
            let report = self.run_iteration(iteration, seed, sweep_point);
            artifact.evidence.instructions |= report.names_instructions;
            // One program id, one set of bytes: a .so rebuilt mid-run would
            // mix results from two programs into one surface.
            let changed = merge_programs(&mut programs, &report.programs)
                .or_else(|| merge_snapshots(&mut snapshots, &report.snapshots));
            if let Some(changed) = changed {
                artifact.iterations.push(report.artifact);
                first_error = Some(changed);
                program_changed = true;
                break;
            }
            if metrics_artifact_filename.is_none() {
                metrics_artifact_filename = report.metrics_artifact_filename.clone();
            }
            if let Some(error) = &report.error {
                eprintln!(
                    "riptide sim failure iteration={} seed={}{coordinate}",
                    iteration,
                    seed_to_hex(&seed)
                );
                eprintln!("riptide sim iteration_error {}", error.replace('\n', " "));
                if artifact.retained_failing_seed.is_none() {
                    artifact.retained_failing_seed = Some(seed_to_hex(&seed));
                }
                // In sweep mode a failing iteration is recorded signal, not a
                // run abort: keep going so every parameter cell is populated.
                if !sweeping {
                    first_error = Some(error.clone());
                    artifact.iterations.push(report.artifact);
                    break;
                }
            }
            artifact.iterations.push(report.artifact);
        }

        artifact.programs = programs
            .into_iter()
            .map(|(program_id, program)| GuidedSimProgramArtifact {
                program_id,
                path: program.path,
                sha256: program.sha256,
            })
            .collect();
        artifact.snapshots = snapshots
            .into_values()
            .map(|snapshot| GuidedSimSnapshotArtifact {
                path: snapshot.path,
                sha256: snapshot.sha256,
            })
            .collect();
        artifact.finalize();
        // A sweep cut short by a changed program did not run to completion.
        if program_changed {
            artifact.status = "failed".to_owned();
        }
        if let Some(out_dir) = &self.config.out_dir {
            write_run_artifact(out_dir, &artifact)?;
        } else if let Some(filename) = metrics_artifact_filename {
            write_run_artifact_file(&filename, &artifact)?;
        }

        match first_error {
            Some(error) => Err(anyhow!(error)),
            None => Ok(()),
        }
    }

    fn run_iteration(
        &self,
        iteration: u64,
        seed: [u8; 32],
        sweep_point: Option<Vec<(&str, f64)>>,
    ) -> IterationRun {
        let mut simulation = T::default();
        simulation.world().set_rng_seed(seed);
        let swept = sweep_point.is_some();
        if let Some(coordinate) = sweep_point {
            // Inject every axis value of the active sweep coordinate before
            // init/flows so flows can read each via `world.sweep_value(name)`,
            // and so EVERY axis is recorded into the iteration artifact even
            // when a given flow never reads it (downstream cartography drops
            // any run missing a value for any declared axis).
            for (name, value) in coordinate {
                simulation.world().record_parameter(name, value);
            }
        }
        let mut flow_counts = BTreeMap::new();
        let mut flow_trace = Vec::new();
        let mut first_failing_flow_step = None;
        let mut first_failure = None;
        let active_trace_idx: Cell<Option<usize>> = Cell::new(None);
        let active_non_flow_context: Cell<Option<GuidedSimFailureContext>> = Cell::new(None);
        let mut dispatched_flows = 0u64;
        let table = T::__riptide_flow_table();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let init_context = GuidedSimFailureContext::new("init", None, simulation.world());
            active_non_flow_context.set(Some(init_context));
            if let Err(run_error) = simulation.__riptide_init() {
                let failure_message = format!("{run_error:#}");
                if first_failure.is_none() {
                    first_failure = Some(GuidedSimFailureArtifact::from_context(
                        init_context,
                        simulation.world(),
                        "returned_error",
                        failure_message,
                    ));
                }
                active_non_flow_context.set(None);
                return Err(run_error);
            }
            active_non_flow_context.set(None);

            for step_index in 0..self.config.flows_per_iteration {
                let selection_context = GuidedSimFailureContext::new(
                    "flow_selection",
                    Some(step_index),
                    simulation.world(),
                );
                active_non_flow_context.set(Some(selection_context));
                let idx = match select_flow(
                    table,
                    simulation.world(),
                    self.replay_flow_sequence.as_deref(),
                    step_index,
                ) {
                    Ok(idx) => idx,
                    Err(run_error) => {
                        let failure_message = format!("{run_error:#}");
                        if first_failure.is_none() {
                            first_failure = Some(GuidedSimFailureArtifact::from_context(
                                selection_context,
                                simulation.world(),
                                "returned_error",
                                failure_message,
                            ));
                        }
                        active_non_flow_context.set(None);
                        return Err(run_error);
                    }
                };
                active_non_flow_context.set(None);

                let flow = &table[idx];
                let tx_log_start = simulation.world().tx_log().len();
                let service_ticks_before = simulation.world().service_tick_count();
                flow_trace.push(GuidedSimFlowTraceStep {
                    step_index,
                    flow_index: idx,
                    flow_name: flow.name.to_owned(),
                    tx_log_start: tx_log_start as u64,
                    tx_log_end: tx_log_start as u64,
                    service_ticks_before,
                    service_ticks_after: service_ticks_before,
                    status: "passed".to_owned(),
                    expected_errors: 0,
                    unexpected_errors: 0,
                    failure_message: None,
                    metrics_after: BTreeMap::new(),
                });
                let trace_idx = flow_trace.len() - 1;
                active_trace_idx.set(Some(trace_idx));

                let name = flow.name.to_owned();
                *flow_counts.entry(name).or_insert(0) += 1;
                dispatched_flows = dispatched_flows.saturating_add(1);
                // Judged right after the flow and again after each service, so
                // a break one service makes and the next repairs is still seen.
                let stepped = simulation.__riptide_dispatch_flow(idx).and_then(|()| {
                    simulation.world().set_step_check_after(None);
                    simulation.__riptide_check_step(step_index)?;
                    for ordinal in 0..simulation.world().service_count() {
                        let service = simulation.world().tick_service(ordinal);
                        simulation.world().set_step_check_after(Some(service));
                        simulation.__riptide_check_step(step_index)?;
                    }
                    Ok(())
                });
                if let Err(run_error) = stepped {
                    let failure_message = format!("{run_error:#}");
                    finalize_flow_trace_step(
                        &mut flow_trace[trace_idx],
                        simulation.world(),
                        "returned_error",
                        Some(failure_message),
                    );
                    if first_failing_flow_step.is_none() {
                        first_failing_flow_step = Some(flow_trace[trace_idx].clone());
                    }
                    if first_failure.is_none() {
                        first_failure = Some(GuidedSimFailureArtifact::from_flow_trace(
                            &flow_trace[trace_idx],
                        ));
                    }
                    active_trace_idx.set(None);
                    return Err(run_error);
                }
                finalize_flow_trace_step(
                    &mut flow_trace[trace_idx],
                    simulation.world(),
                    "passed",
                    None,
                );
                active_trace_idx.set(None);
            }

            let end_context = GuidedSimFailureContext::new("end", None, simulation.world());
            active_non_flow_context.set(Some(end_context));
            if let Err(run_error) = simulation.__riptide_end() {
                let failure_message = format!("{run_error:#}");
                if first_failure.is_none() {
                    first_failure = Some(GuidedSimFailureArtifact::from_context(
                        end_context,
                        simulation.world(),
                        "returned_error",
                        failure_message,
                    ));
                }
                active_non_flow_context.set(None);
                return Err(run_error);
            }
            active_non_flow_context.set(None);
            Ok(())
        }));

        let mut error = None;
        let mut panic = false;
        match result {
            Ok(Ok(())) => {
                if self.config.debug {
                    dump_tx_log(simulation.world(), &flow_trace);
                }
            }
            Ok(Err(run_error)) => {
                dump_tx_log(simulation.world(), &flow_trace);
                error = Some(format!("{run_error:#}"));
            }
            Err(payload) => {
                let panic_error = format!("simulation panicked: {}", panic_message(&payload));
                if let Some(trace_idx) = active_trace_idx.take() {
                    finalize_flow_trace_step(
                        &mut flow_trace[trace_idx],
                        simulation.world(),
                        "panic",
                        Some(panic_error.clone()),
                    );
                    if first_failing_flow_step.is_none() {
                        first_failing_flow_step = Some(flow_trace[trace_idx].clone());
                    }
                    if first_failure.is_none() {
                        first_failure = Some(GuidedSimFailureArtifact::from_flow_trace(
                            &flow_trace[trace_idx],
                        ));
                    }
                } else if let Some(context) = active_non_flow_context.take() {
                    if first_failure.is_none() {
                        first_failure = Some(GuidedSimFailureArtifact::from_context(
                            context,
                            simulation.world(),
                            "panic",
                            panic_error.clone(),
                        ));
                    }
                }
                dump_tx_log(simulation.world(), &flow_trace);
                panic = true;
                error = Some(panic_error);
            }
        }

        let regression_context =
            GuidedSimFailureContext::new("regression", None, simulation.world());
        let regression = match collect_regression_hashes(simulation.world()) {
            Ok(regression) => regression,
            Err(regression_error) => {
                let failure_message = format!("regression hash failed: {regression_error:#}");
                if error.is_none() {
                    error = Some(failure_message.clone());
                }
                if first_failure.is_none() {
                    first_failure = Some(GuidedSimFailureArtifact::from_context(
                        regression_context,
                        simulation.world(),
                        "returned_error",
                        failure_message,
                    ));
                }
                RegressionArtifact::default()
            }
        };

        let world = simulation.world();
        let metrics_artifact_filename = world
            .metrics_config()
            .enabled
            .then(|| world.metrics_config().filename.as_deref())
            .flatten()
            .map(PathBuf::from);
        let parameters = world.iteration_parameters().clone();
        let sweep_axes_read = swept.then(|| world.sweep_axes_read());
        let recipe_sweep_values = swept.then(|| world.recipe_sweep_values());
        let metrics = world.iteration_metrics().clone();
        let invariant_fires = world.iteration_invariant_fires().to_vec();
        let invariant_steps = world.iteration_invariant_steps().to_vec();
        let step_checked_invariants = world.iteration_step_checked().to_vec();
        let skipped = world.iteration_skips().clone();
        let skip_reasons = world.iteration_skip_reasons();
        let trigger_observations = world.iteration_trigger_observations();
        let programs = world.loaded_programs().clone();
        let snapshots = world.loaded_snapshots().clone();
        let tx_log = world.tx_log().to_vec();
        let names_instructions = world.names_instructions();
        let status = if panic {
            "panic"
        } else if error.is_some() {
            "failed"
        } else {
            "passed"
        }
        .to_owned();

        IterationRun {
            error: error.clone(),
            metrics_artifact_filename,
            names_instructions,
            programs,
            snapshots,
            artifact: GuidedSimIterationArtifact {
                iteration,
                seed: seed_to_hex(&seed),
                status,
                dispatched_flows,
                flow_counts,
                flow_trace,
                first_failing_flow_step,
                first_failure,
                tx_outcomes: tx_log,
                service_ticks: world.service_tick_count(),
                regression,
                error,
                panic,
                parameters,
                sweep_axes_read,
                recipe_sweep_values,
                metrics,
                invariant_fires,
                invariant_steps,
                step_checked_invariants,
                skipped,
                skip_reasons,
                trigger_observations,
            },
        }
    }
}

impl<T: RiptideSimulation> SimulationRunner<T> {
    /// Check every invariant declared by the sim's `#[violations]` method: on
    /// the first iteration's seed, run init and the flows, inject the
    /// invariant's violation, run the end-of-run check, and report whether
    /// the invariant recorded a fire. An invariant that already fires without
    /// the injection did not fire because of it. Every check, and the
    /// uninjected baseline, runs on a fresh simulation.
    pub fn firing_check(&self) -> Result<FiringCheckReport> {
        let seed = iteration_seed(self.config.seed, 0);
        let mut baseline = self.reach_end(seed)?;
        let declared = baseline
            .__riptide_violations()
            .into_iter()
            .map(|check| check.invariant)
            .collect::<Vec<_>>();
        let fired_in_flows = baseline.world().iteration_invariant_fires().to_vec();
        baseline.world().clear_invariant_fires();
        // Another invariant may already fail here; only recorded fires count.
        let _ = run_end(&mut baseline);
        let fire_without_injection = baseline.world().iteration_invariant_fires().to_vec();
        let invariants = declared
            .into_iter()
            .enumerate()
            .map(|(index, invariant)| {
                let quiet = !fire_without_injection.contains(&invariant);
                let judged_in_flow = fired_in_flows.contains(&invariant);
                self.fire(seed, index, invariant, quiet, judged_in_flow)
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(FiringCheckReport {
            seed: seed_to_hex(&seed),
            flows_per_iteration: self.config.flows_per_iteration,
            invariants,
        })
    }

    fn reach_end(&self, seed: [u8; 32]) -> Result<T> {
        let table = T::__riptide_flow_table();
        let reached = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> Result<T> {
            let mut simulation = T::default();
            simulation.world().set_rng_seed(seed);
            simulation
                .__riptide_init()
                .map_err(|error| anyhow!("init failed before the Firing Check: {error:#}"))?;
            for step_index in 0..self.config.flows_per_iteration {
                let idx = select_flow(
                    table,
                    simulation.world(),
                    self.replay_flow_sequence.as_deref(),
                    step_index,
                )?;
                simulation.__riptide_dispatch_flow(idx).map_err(|error| {
                    anyhow!(
                        "flow {} failed at step {step_index} before the Firing Check: {error:#}",
                        table[idx].name
                    )
                })?;
                simulation.world().tick_services();
            }
            Ok(simulation)
        }));
        reached.unwrap_or_else(|payload| {
            Err(anyhow!(
                "simulation panicked before the Firing Check: {}",
                panic_message(&payload)
            ))
        })
    }

    fn fire(
        &self,
        seed: [u8; 32],
        index: usize,
        invariant: String,
        quiet_without_injection: bool,
        judged_in_flow: bool,
    ) -> Result<FiringCheckOutcome> {
        let mut simulation = self.reach_end(seed)?;
        let check = simulation
            .__riptide_violations()
            .into_iter()
            .nth(index)
            .filter(|check| check.invariant == invariant)
            .ok_or_else(|| anyhow!("the #[violations] declarations changed between runs"))?;
        let violation = check.violation.describe();
        let outcome = |result, detail: Option<String>| FiringCheckOutcome {
            invariant: invariant.clone(),
            violation: violation.clone(),
            result,
            detail,
        };

        if !quiet_without_injection {
            return Ok(outcome(
                FiringResult::DidNotFire,
                Some("the invariant fires without the injection".to_owned()),
            ));
        }

        simulation.world().clear_invariant_fires();
        if let Err(error) = check.violation.apply(simulation.world()) {
            return Ok(outcome(
                FiringResult::DidNotFire,
                Some(format!("the violation could not be applied: {error:#}")),
            ));
        }
        let end = run_end(&mut simulation);
        if fires(&mut simulation, &invariant) {
            return Ok(outcome(FiringResult::Fired, None));
        }
        if judged_in_flow {
            return Ok(outcome(
                FiringResult::DidNotFire,
                Some(
                    "a flow records this invariant's fire, but the injection lands after the flows: \
                     record its baseline as a metric in the flow and judge it in the end-of-run check"
                        .to_owned(),
                ),
            ));
        }
        // An end that fails without recording any fire checks its invariants
        // some other way than `run_expression_invariants`.
        let unrecorded = simulation.world().iteration_invariant_fires().is_empty();
        Ok(outcome(
            FiringResult::DidNotFire,
            end.err().filter(|_| unrecorded).map(|error| {
                format!("the end-of-run check failed without recording an invariant fire: {error}")
            }),
        ))
    }
}

/// Run the sim's end-of-run check, turning a panic into an error.
fn run_end<T: RiptideSimulation>(simulation: &mut T) -> Result<(), String> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| simulation.__riptide_end())) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(format!("{error:#}")),
        Err(payload) => Err(format!("panicked: {}", panic_message(&payload))),
    }
}

fn fires<T: RiptideSimulation>(simulation: &mut T, invariant: &str) -> bool {
    simulation
        .world()
        .iteration_invariant_fires()
        .iter()
        .any(|name| name == invariant)
}

pub fn run<T>() -> ExitCode
where
    T: RiptideSimulation,
{
    let args = RunnerArgs::parse();
    let firing_check = args.firing_check;
    match args.try_into_config().and_then(|config| {
        let runner = SimulationRunner::<T>::new(config);
        if firing_check {
            let report = runner.firing_check()?;
            println!("riptide firing-check {}", serde_json::to_string(&report)?);
            Ok(())
        } else {
            runner.run()
        }
    }) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("riptide sim: {error:#}");
            ExitCode::from(1)
        }
    }
}

fn pick_flow(table: &[FlowSpec], world: &mut World) -> Result<usize> {
    if table.is_empty() {
        anyhow::bail!("simulation has no #[flow] methods");
    }
    let total: u64 = table.iter().map(|flow| flow.weight).sum();
    if total == 0 {
        anyhow::bail!("simulation flow table has total weight 0");
    }
    let mut cursor = world.rng().random_from_range(0..total);
    for (idx, flow) in table.iter().enumerate() {
        if cursor < flow.weight {
            return Ok(idx);
        }
        cursor -= flow.weight;
    }
    Ok(table.len() - 1)
}

fn select_flow(
    table: &[FlowSpec],
    world: &mut World,
    replay_flow_sequence: Option<&[usize]>,
    step_index: u64,
) -> Result<usize> {
    match replay_flow_sequence {
        Some(sequence) => replay_flow_index(table, sequence, step_index),
        None => pick_flow(table, world),
    }
}

fn replay_flow_index(table: &[FlowSpec], sequence: &[usize], step_index: u64) -> Result<usize> {
    if table.is_empty() {
        anyhow::bail!("simulation has no #[flow] methods");
    }
    let sequence_index = usize::try_from(step_index)
        .map_err(|_| anyhow!("replay step index {step_index} exceeds platform usize"))?;
    let flow_index = *sequence.get(sequence_index).ok_or_else(|| {
        anyhow!(
            "replay flow sequence exhausted at step {step_index}: {} entries available",
            sequence.len()
        )
    })?;
    if flow_index >= table.len() {
        anyhow::bail!(
            "replay flow index {flow_index} at step {step_index} is out of range for {} configured flows",
            table.len()
        );
    }
    Ok(flow_index)
}

fn iteration_seed(mut seed: [u8; 32], iteration: u64) -> [u8; 32] {
    let bytes = iteration.to_le_bytes();
    for (idx, byte) in bytes.iter().enumerate() {
        seed[24 + idx] ^= byte;
    }
    seed
}

#[derive(Debug)]
struct IterationRun {
    artifact: GuidedSimIterationArtifact,
    error: Option<String>,
    metrics_artifact_filename: Option<PathBuf>,
    names_instructions: bool,
    programs: BTreeMap<String, LoadedProgram>,
    snapshots: BTreeMap<String, LoadedSnapshot>,
}

/// An account snapshot file the run started from, the same in every iteration.
#[derive(Debug, Serialize)]
struct GuidedSimSnapshotArtifact {
    path: String,
    sha256: String,
}

/// A program the run executed, the same in every iteration.
#[derive(Debug, Serialize)]
struct GuidedSimProgramArtifact {
    program_id: String,
    path: String,
    sha256: String,
}

/// What a run's transaction outcomes can evidence, so a reader tells "nothing
/// was sent" from "this run could not say": `instructions` when a namer was
/// registered, `actors` always for this runtime (persona steps and `.actor`
/// tag every outcome they send).
#[derive(Debug, Default, Serialize)]
struct GuidedSimEvidence {
    instructions: bool,
    actors: bool,
}

#[derive(Debug, Serialize)]
struct GuidedSimRunArtifact {
    schema_version: u32,
    trace_schema_version: u32,
    status: String,
    iterations_requested: u64,
    flows_per_iteration: u64,
    base_seed: String,
    retained_failing_seed: Option<String>,
    totals: GuidedSimTotals,
    evidence: GuidedSimEvidence,
    /// Every program loaded from a `.so`, sorted by program id.
    programs: Vec<GuidedSimProgramArtifact>,
    /// Every account snapshot file loaded, sorted by path.
    snapshots: Vec<GuidedSimSnapshotArtifact>,
    iterations: Vec<GuidedSimIterationArtifact>,
    /// The axes this run swept, in declared order; empty outside a sweep.
    /// A sweep that ran to completion is `passed` even though cells failed,
    /// so a reader tells a sweep from one run by this, not by `parameters`
    /// (which a flow may record in any run).
    sweep_axes: Vec<String>,
}

impl GuidedSimRunArtifact {
    fn new(config: &RunnerConfig) -> Self {
        Self {
            schema_version: 1,
            trace_schema_version: 1,
            status: "running".to_owned(),
            iterations_requested: match &config.sweep {
                Some(sweep) => sweep.total_iterations(),
                None => config.iterations,
            },
            flows_per_iteration: config.flows_per_iteration,
            base_seed: seed_to_hex(&config.seed),
            retained_failing_seed: None,
            totals: GuidedSimTotals::default(),
            evidence: GuidedSimEvidence {
                instructions: false,
                actors: true,
            },
            programs: Vec::new(),
            snapshots: Vec::new(),
            iterations: Vec::new(),
            sweep_axes: config
                .sweep
                .as_ref()
                .map(|sweep| sweep.axes.iter().map(|axis| axis.name.clone()).collect())
                .unwrap_or_default(),
        }
    }

    fn finalize(&mut self) {
        let mut totals = GuidedSimTotals {
            iterations: self.iterations.len() as u64,
            ..GuidedSimTotals::default()
        };
        for iteration in &self.iterations {
            totals.flows = totals.flows.saturating_add(iteration.dispatched_flows);
            totals.service_ticks = totals.service_ticks.saturating_add(iteration.service_ticks);
            if iteration.panic {
                totals.panics = totals.panics.saturating_add(1);
            }
            if iteration.error.is_some() && !iteration.panic {
                totals.errors = totals.errors.saturating_add(1);
            }
            for outcome in &iteration.tx_outcomes {
                totals.compute_units = totals
                    .compute_units
                    .saturating_add(outcome.compute_units_consumed);
                if outcome.ok {
                    totals.tx_success = totals.tx_success.saturating_add(1);
                } else if outcome.expected_error {
                    totals.expected_errors = totals.expected_errors.saturating_add(1);
                } else {
                    totals.unexpected_errors = totals.unexpected_errors.saturating_add(1);
                }
            }
        }
        // A sweep that ran to completion is `passed`: failing cells are the
        // recorded signal, not a run abort. Outside a sweep, a retained failing
        // seed means the run stopped on first failure.
        self.status = if self.retained_failing_seed.is_some() && self.sweep_axes.is_empty() {
            "failed".to_owned()
        } else {
            "passed".to_owned()
        };
        self.totals = totals;
    }
}

#[derive(Debug, Default, Serialize)]
struct GuidedSimTotals {
    iterations: u64,
    flows: u64,
    tx_success: u64,
    expected_errors: u64,
    unexpected_errors: u64,
    compute_units: u64,
    service_ticks: u64,
    errors: u64,
    panics: u64,
}

#[derive(Debug, Serialize)]
struct GuidedSimIterationArtifact {
    iteration: u64,
    seed: String,
    status: String,
    dispatched_flows: u64,
    flow_counts: BTreeMap<String, u64>,
    flow_trace: Vec<GuidedSimFlowTraceStep>,
    first_failing_flow_step: Option<GuidedSimFlowTraceStep>,
    first_failure: Option<GuidedSimFailureArtifact>,
    tx_outcomes: Vec<TxOutcome>,
    service_ticks: u64,
    regression: RegressionArtifact,
    error: Option<String>,
    panic: bool,
    /// Swept-parameter coordinates for this iteration (e.g. `rate_shock_bps`).
    /// Additive and omitted when empty so non-sweep guided-sim artifacts keep
    /// byte-identical serialization (and `trace_schema_version` stays 1).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    parameters: BTreeMap<String, f64>,
    /// In a swept iteration, every axis the sim read with `sweep_value`, even
    /// none: a swept axis missing here varied nothing. Omitted outside a sweep.
    #[serde(skip_serializing_if = "Option::is_none")]
    sweep_axes_read: Option<Vec<String>>,
    /// In a swept iteration, the value each recipe `{ sweep = .. }` site
    /// gave, by axis and site: a recipe varies an axis only if one site's
    /// value differs between coordinates. Omitted outside a sweep.
    #[serde(skip_serializing_if = "Option::is_none")]
    recipe_sweep_values: Option<BTreeMap<String, BTreeMap<String, u64>>>,
    /// Outcome metrics a flow recorded for risk-surface cell percentiles.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    metrics: BTreeMap<String, f64>,
    /// Error-severity invariant fires a flow recorded; non-empty marks the
    /// iteration as a surface `fail`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    invariant_fires: Vec<String>,
    /// Each change in what the checks after every flow step found, in order:
    /// a breach, then a recovery, reads as two entries.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    invariant_steps: Vec<crate::world::InvariantStep>,
    /// The invariants judged after flow steps this iteration; one with no
    /// entry in `invariant_steps` held at every step.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    step_checked_invariants: Vec<String>,
    /// Persona actions skipped before sending, by instruction: an account
    /// they read was gone. An instruction only ever skipped was never tested.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    skipped: BTreeMap<String, u64>,
    /// Why each was skipped: the persona, the account that was gone and the
    /// slot that could not be derived without it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    skip_reasons: Vec<crate::world::SkipCount>,
    /// Each trigger key an actor decided on this iteration, and whether it
    /// ever had a value: a trigger on one that never did could not fire.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    trigger_observations: Vec<crate::world::TriggerObservation>,
}

#[derive(Debug, Clone, Serialize)]
struct GuidedSimFlowTraceStep {
    step_index: u64,
    flow_index: usize,
    flow_name: String,
    tx_log_start: u64,
    tx_log_end: u64,
    service_ticks_before: u64,
    service_ticks_after: u64,
    status: String,
    expected_errors: u64,
    unexpected_errors: u64,
    failure_message: Option<String>,
    /// The metrics recorded by the end of this step, which a replay prints so
    /// an agent sees the state each flow left. Not written to the run artifact.
    #[serde(skip)]
    metrics_after: BTreeMap<String, f64>,
}

#[derive(Debug, Clone, Serialize)]
struct GuidedSimFailureArtifact {
    stage: String,
    status: String,
    step_index: Option<u64>,
    flow_index: Option<usize>,
    flow_name: Option<String>,
    tx_log_start: u64,
    tx_log_end: u64,
    service_ticks_before: u64,
    service_ticks_after: u64,
    failure_message: String,
}

impl GuidedSimFailureArtifact {
    fn from_flow_trace(step: &GuidedSimFlowTraceStep) -> Self {
        Self {
            stage: "flow".to_owned(),
            status: step.status.clone(),
            step_index: Some(step.step_index),
            flow_index: Some(step.flow_index),
            flow_name: Some(step.flow_name.clone()),
            tx_log_start: step.tx_log_start,
            tx_log_end: step.tx_log_end,
            service_ticks_before: step.service_ticks_before,
            service_ticks_after: step.service_ticks_after,
            failure_message: step.failure_message.clone().unwrap_or_default(),
        }
    }

    fn from_context(
        context: GuidedSimFailureContext,
        world: &World,
        status: &str,
        failure_message: String,
    ) -> Self {
        Self {
            stage: context.stage.to_owned(),
            status: status.to_owned(),
            step_index: context.step_index,
            flow_index: None,
            flow_name: None,
            tx_log_start: context.tx_log_start as u64,
            tx_log_end: world.tx_log().len() as u64,
            service_ticks_before: context.service_ticks_before,
            service_ticks_after: world.service_tick_count(),
            failure_message,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct GuidedSimFailureContext {
    stage: &'static str,
    step_index: Option<u64>,
    tx_log_start: usize,
    service_ticks_before: u64,
}

impl GuidedSimFailureContext {
    fn new(stage: &'static str, step_index: Option<u64>, world: &World) -> Self {
        Self {
            stage,
            step_index,
            tx_log_start: world.tx_log().len(),
            service_ticks_before: world.service_tick_count(),
        }
    }
}

#[derive(Debug, Default, Serialize)]
struct RegressionArtifact {
    enabled: bool,
    account_hashes: BTreeMap<String, String>,
    expected_state_hashes: Vec<String>,
}

fn collect_regression_hashes(world: &World) -> Result<RegressionArtifact> {
    let config = world.regression_config();
    if !config.enabled {
        return Ok(RegressionArtifact::default());
    }

    let mut account_hashes = BTreeMap::new();
    for account in &config.accounts {
        let pubkey = Pubkey::from_str(account)
            .map_err(|error| anyhow!("invalid regression account pubkey `{account}`: {error}"))?;
        account_hashes.insert(account.clone(), world.account_state_hash(&pubkey)?);
    }

    if !config.state_hashes.is_empty() && config.state_hashes.len() != account_hashes.len() {
        anyhow::bail!(
            "regression state_hashes length {} does not match selected account count {}",
            config.state_hashes.len(),
            account_hashes.len()
        );
    }

    if !config.state_hashes.is_empty() {
        for ((account, actual), expected) in account_hashes.iter().zip(&config.state_hashes) {
            if actual != expected {
                anyhow::bail!(
                    "regression hash mismatch for {account}: expected {expected}, got {actual}"
                );
            }
        }
    }

    Ok(RegressionArtifact {
        enabled: true,
        account_hashes,
        expected_state_hashes: config.state_hashes.clone(),
    })
}

fn finalize_flow_trace_step(
    step: &mut GuidedSimFlowTraceStep,
    world: &World,
    status: &str,
    failure_message: Option<String>,
) {
    let tx_log_end = world.tx_log().len();
    let (expected_errors, unexpected_errors) =
        tx_error_counts(world.tx_log(), step.tx_log_start as usize, tx_log_end);
    step.tx_log_end = tx_log_end as u64;
    step.service_ticks_after = world.service_tick_count();
    step.status = status.to_owned();
    step.expected_errors = expected_errors;
    step.unexpected_errors = unexpected_errors;
    step.failure_message = failure_message;
    step.metrics_after = world.iteration_metrics().clone();
}

fn tx_error_counts(tx_log: &[TxOutcome], start: usize, end: usize) -> (u64, u64) {
    let mut expected_errors = 0u64;
    let mut unexpected_errors = 0u64;
    for outcome in tx_log.iter().take(end).skip(start) {
        if outcome.ok {
            continue;
        }
        if outcome.expected_error {
            expected_errors = expected_errors.saturating_add(1);
        } else {
            unexpected_errors = unexpected_errors.saturating_add(1);
        }
    }
    (expected_errors, unexpected_errors)
}

fn write_run_artifact(out_dir: &PathBuf, artifact: &GuidedSimRunArtifact) -> Result<()> {
    fs::create_dir_all(out_dir).map_err(|error| {
        anyhow!(
            "create guided sim artifact dir {}: {error}",
            out_dir.display()
        )
    })?;
    let artifact_path = out_dir.join("guided-sim-run.json");
    write_whole(
        &artifact_path,
        &serde_json::to_vec_pretty(artifact).expect("guided sim artifact serializes"),
    )
    .map_err(|error| {
        anyhow!(
            "write guided sim artifact {}: {error}",
            artifact_path.display()
        )
    })?;
    if let Some(seed) = &artifact.retained_failing_seed {
        fs::write(out_dir.join("failing-seed.txt"), format!("{seed}\n")).map_err(|error| {
            anyhow!(
                "write guided sim failing seed {}: {error}",
                out_dir.join("failing-seed.txt").display()
            )
        })?;
    }
    Ok(())
}

fn write_run_artifact_file(path: &Path, artifact: &GuidedSimRunArtifact) -> Result<()> {
    if let Some(parent) = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        fs::create_dir_all(parent).map_err(|error| {
            anyhow!(
                "create guided sim artifact dir {}: {error}",
                parent.display()
            )
        })?;
    }
    write_whole(
        path,
        &serde_json::to_vec_pretty(artifact).expect("guided sim artifact serializes"),
    )
    .map_err(|error| anyhow!("write guided sim artifact {}: {error}", path.display()))
}

fn dump_tx_log(world: &World, flow_trace: &[GuidedSimFlowTraceStep]) {
    for line in replay_log_lines(world.tx_log(), flow_trace) {
        eprintln!("{line}");
    }
    for line in flow_metric_lines(flow_trace) {
        eprintln!("{line}");
    }
    for line in replay_signal_lines(world) {
        eprintln!("{line}");
    }
}

/// Every transaction with its error and program logs, each run of them headed
/// by the tick it ran in: `init` before the first flow step, the step index and
/// flow name during one, `after <n>` between steps (services), `end` after the
/// last (the end-of-run checks). A Causal Trace cites these ticks.
fn replay_log_lines(tx_log: &[TxOutcome], flow_trace: &[GuidedSimFlowTraceStep]) -> Vec<String> {
    let mut lines = Vec::new();
    let mut current_tick = None;
    for (index, outcome) in tx_log.iter().enumerate() {
        let index = index as u64;
        let tick = match flow_trace
            .iter()
            .rev()
            .find(|step| step.tx_log_start <= index)
        {
            None => "init".to_owned(),
            Some(step) if index < step.tx_log_end => {
                format!("{} flow={}", step.step_index, step.flow_name)
            }
            Some(step)
                if flow_trace.last().map(|last| last.step_index) == Some(step.step_index) =>
            {
                "end".to_owned()
            }
            Some(step) => format!("after {}", step.step_index),
        };
        if current_tick.as_deref() != Some(tick.as_str()) {
            lines.push(format!("riptide sim tick {tick}"));
            current_tick = Some(tick);
        }
        let actor = outcome
            .actor
            .as_deref()
            .map(|actor| format!(" actor={actor}"))
            .unwrap_or_default();
        lines.push(format!(
            "tx label={} ok={} signature={} compute_units={}{actor}",
            outcome.label.as_deref().unwrap_or("unlabelled"),
            outcome.ok,
            outcome.signature,
            outcome.compute_units_consumed
        ));
        if let Some(error) = &outcome.error {
            lines.push(format!("  error={error}"));
        }
        if let Some(name) = &outcome.error_name {
            lines.push(format!("  error_name={name}"));
        }
        lines.extend(outcome.logs.iter().map(|log| format!("  {log}")));
    }
    lines
}

/// The metrics each flow step left recorded, one line per step that has any:
/// `riptide sim flow_metrics <step> name=value ...`. A flow that records the
/// state it reads (reserves, a position) shows what each step changed.
fn flow_metric_lines(flow_trace: &[GuidedSimFlowTraceStep]) -> Vec<String> {
    flow_trace
        .iter()
        .filter(|step| !step.metrics_after.is_empty())
        .map(|step| {
            let metrics = step
                .metrics_after
                .iter()
                .map(|(name, value)| format!("{name}={value}"))
                .collect::<Vec<_>>()
                .join(" ");
            format!("riptide sim flow_metrics {} {metrics}", step.step_index)
        })
        .collect()
}

/// What the iteration recorded besides its transactions, one line each, so a
/// replay shows the parameters it ran at, its metrics and which invariants
/// fired.
fn replay_signal_lines(world: &World) -> Vec<String> {
    let parameters = world
        .iteration_parameters()
        .iter()
        .map(|(name, value)| format!("riptide sim parameter {name}={value}"));
    let metrics = world
        .iteration_metrics()
        .iter()
        .map(|(name, value)| format!("riptide sim metric {name}={value}"));
    let fires = world
        .iteration_invariant_fires()
        .iter()
        .map(|name| format!("riptide sim invariant_fire {name}"));
    let steps = world.iteration_invariant_steps().iter().map(|entry| {
        let outcome = match entry.outcome {
            crate::world::StepOutcome::Held => "held",
            crate::world::StepOutcome::Breached => "breached",
            crate::world::StepOutcome::Unavailable => "unavailable",
        };
        let after = entry
            .service
            .as_deref()
            .map(|service| format!(" after={service}"))
            .unwrap_or_default();
        format!(
            "riptide sim invariant_step {} step={} {outcome}{after}",
            entry.invariant, entry.step
        )
    });
    parameters
        .chain(metrics)
        .chain(fires)
        .chain(steps)
        .collect()
}

fn panic_message(payload: &Box<dyn Any + Send>) -> String {
    if let Some(message) = payload.downcast_ref::<String>() {
        return message.clone();
    }
    if let Some(message) = payload.downcast_ref::<&'static str>() {
        return (*message).to_owned();
    }
    "unknown panic payload".to_owned()
}

#[derive(Debug, Parser)]
struct RunnerArgs {
    #[arg(long, default_value_t = 1)]
    iterations: u64,
    #[arg(long = "flows", default_value_t = 1)]
    flows_per_iteration: u64,
    #[arg(long)]
    seed: Option<String>,
    #[arg(long)]
    debug: bool,
    #[arg(long = "out")]
    out_dir: Option<PathBuf>,
    /// Sweep a named parameter as `name=v1,v2,...`. Repeat the flag to declare
    /// additional axes; the runner then runs the cross-product of every axis
    /// with `seeds-per-value` seed replicates per coordinate, recording each
    /// axis value as the iteration's risk-surface coordinate. A single `--sweep`
    /// is the byte-identical single-axis case. Overrides `--iterations`.
    #[arg(long = "sweep")]
    sweep: Vec<String>,
    /// Seed replicates per swept value (default 1). Only used with `--sweep`.
    #[arg(long = "seeds-per-value", default_value_t = 1)]
    seeds_per_value: u64,
    /// Run each declared invariant's Firing Check on the first iteration's
    /// seed instead of the simulation, and print the report as one
    /// `riptide firing-check <json>` line. Writes no run artifact.
    #[arg(long = "firing-check", conflicts_with_all = ["sweep", "out_dir"])]
    firing_check: bool,
}

impl RunnerArgs {
    fn try_into_config(self) -> Result<RunnerConfig> {
        let sweep = if self.sweep.is_empty() {
            None
        } else {
            Some(parse_sweep_spec(&self.sweep, self.seeds_per_value)?)
        };
        Ok(RunnerConfig {
            iterations: self.iterations,
            flows_per_iteration: self.flows_per_iteration,
            seed: match self.seed {
                Some(seed) => seed_from_hex(&seed)?,
                None => RunnerConfig::default().seed,
            },
            debug: self.debug,
            out_dir: self.out_dir,
            sweep,
        })
    }
}

/// Parse one or more `name=v1,v2,...` axis specs into a `SweepConfig`. Each
/// spec becomes an axis; the runner runs their cross-product. The declared
/// order is preserved (axis 0 is the outermost dimension), and a single spec
/// is the byte-identical single-axis case.
fn parse_sweep_spec(specs: &[String], seeds_per_value: u64) -> Result<SweepConfig> {
    if seeds_per_value == 0 {
        anyhow::bail!("--seeds-per-value must be at least 1");
    }
    let axes = specs
        .iter()
        .map(|spec| parse_sweep_axis(spec))
        .collect::<Result<Vec<SweepAxis>>>()?;
    if axes.is_empty() {
        anyhow::bail!("--sweep must declare at least one axis");
    }
    Ok(SweepConfig {
        axes,
        seeds_per_value,
    })
}

/// Parse a single `name=v1,v2,...` axis spec. Values are finite f64 and the
/// declared value order is preserved.
fn parse_sweep_axis(spec: &str) -> Result<SweepAxis> {
    let (name, values) = spec
        .split_once('=')
        .ok_or_else(|| anyhow!("--sweep must be `name=v1,v2,...`, got {spec:?}"))?;
    let name = name.trim();
    if name.is_empty() {
        anyhow::bail!("--sweep parameter name must be non-empty in {spec:?}");
    }
    let values = values
        .split(',')
        .map(|raw| raw.trim())
        .filter(|raw| !raw.is_empty())
        .map(|raw| {
            raw.parse::<f64>()
                .map_err(|_| anyhow!("--sweep value {raw:?} is not a number"))
                .and_then(|value| {
                    if value.is_finite() {
                        Ok(value)
                    } else {
                        Err(anyhow!("--sweep value {raw:?} must be finite"))
                    }
                })
        })
        .collect::<Result<Vec<f64>>>()?;
    if values.is_empty() {
        anyhow::bail!("--sweep must declare at least one value in {spec:?}");
    }
    Ok(SweepAxis {
        name: name.to_owned(),
        values,
    })
}

/// Add one iteration's loaded programs to the run's; the message naming the
/// program whose bytes differ from an earlier iteration's, if one does.
fn merge_programs(
    run: &mut BTreeMap<String, LoadedProgram>,
    iteration: &BTreeMap<String, LoadedProgram>,
) -> Option<String> {
    for (program_id, program) in iteration {
        match run.get(program_id) {
            Some(earlier) if earlier.sha256 != program.sha256 => {
                return Some(format!(
                    "program {program_id} changed during the run: {} had sha256 {} in an earlier iteration and {} now; rebuild it before the run, not during",
                    program.path, earlier.sha256, program.sha256
                ));
            }
            Some(_) => {}
            None => {
                run.insert(program_id.clone(), program.clone());
            }
        }
    }
    None
}

/// Add one iteration's snapshots to the run's. A cached snapshot read with
/// different bytes than an earlier iteration loaded was edited mid-run; one
/// this iteration fetched (`overwrite = true`) replaces the earlier record,
/// since the file on disk is now what it wrote.
fn merge_snapshots(
    run: &mut BTreeMap<String, LoadedSnapshot>,
    iteration: &BTreeMap<String, LoadedSnapshot>,
) -> Option<String> {
    for (path, snapshot) in iteration {
        match run.get(path) {
            Some(earlier) if earlier.sha256 != snapshot.sha256 && !snapshot.fetched => {
                return Some(format!(
                    "account snapshot {path} changed during the run: it had sha256 {} in an earlier iteration and {} now; edit snapshots before the run, not during",
                    earlier.sha256, snapshot.sha256
                ));
            }
            Some(earlier) if earlier.sha256 == snapshot.sha256 => {}
            _ => {
                run.insert(path.clone(), snapshot.clone());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::riptide_sim;
    use serde_json::Value;
    use solana_account::Account;
    use solana_system_interface::instruction::transfer;

    fn loaded(sha256: &str) -> LoadedProgram {
        LoadedProgram {
            path: "../../target/deploy/pool.so".to_owned(),
            sha256: sha256.to_owned(),
        }
    }

    #[test]
    fn a_program_rebuilt_between_iterations_fails_the_run() {
        let mut run = BTreeMap::new();
        let first = BTreeMap::from([("Pool111".to_owned(), loaded("aa"))]);
        assert_eq!(merge_programs(&mut run, &first), None);
        assert_eq!(merge_programs(&mut run, &first), None);
        let rebuilt = BTreeMap::from([("Pool111".to_owned(), loaded("bb"))]);
        let message = merge_programs(&mut run, &rebuilt).expect("a changed program is refused");
        assert!(
            message.contains("program Pool111 changed during the run"),
            "{message}"
        );
        assert_eq!(run["Pool111"].sha256, "aa");
    }

    #[test]
    fn a_snapshot_edited_between_iterations_fails_the_run_but_a_refetch_does_not() {
        let snapshot = |sha256: &str, fetched| LoadedSnapshot {
            path: "fork-cache/mainnet/Pool.json".to_owned(),
            sha256: sha256.to_owned(),
            fetched,
        };
        let key = "fork-cache/mainnet/Pool.json".to_owned();
        let mut run = BTreeMap::new();
        let first = BTreeMap::from([(key.clone(), snapshot("aa", true))]);
        assert_eq!(merge_snapshots(&mut run, &first), None);
        let cached = BTreeMap::from([(key.clone(), snapshot("aa", false))]);
        assert_eq!(merge_snapshots(&mut run, &cached), None);

        let refetched = BTreeMap::from([(key.clone(), snapshot("bb", true))]);
        assert_eq!(merge_snapshots(&mut run, &refetched), None);
        assert_eq!(
            run[&key].sha256, "bb",
            "the record follows the file a fetch wrote"
        );

        let edited = BTreeMap::from([(key.clone(), snapshot("cc", false))]);
        let message = merge_snapshots(&mut run, &edited).expect("an edited cache is refused");
        assert!(message.contains("changed during the run"), "{message}");
    }

    fn tx(label: &str, ok: bool) -> TxOutcome {
        TxOutcome {
            label: Some(label.to_owned()),
            ok,
            expected_error: false,
            signature: "sig".to_owned(),
            error: (!ok).then(|| "custom program error: 0x1772".to_owned()),
            logs: Vec::new(),
            compute_units_consumed: 100,
            instructions: Vec::new(),
            actor: None,
            error_name: None,
            refusal: None,
        }
    }

    fn step(step_index: u64, flow_name: &str, start: u64, end: u64) -> GuidedSimFlowTraceStep {
        GuidedSimFlowTraceStep {
            step_index,
            flow_index: 0,
            flow_name: flow_name.to_owned(),
            tx_log_start: start,
            tx_log_end: end,
            service_ticks_before: 0,
            service_ticks_after: 0,
            status: "passed".to_owned(),
            expected_errors: 0,
            unexpected_errors: 0,
            failure_message: None,
            metrics_after: BTreeMap::new(),
        }
    }

    #[test]
    fn a_replay_prints_the_metrics_each_flow_step_left() {
        let mut first = step(0, "trade", 0, 2);
        first.metrics_after =
            BTreeMap::from([("reserve_a".to_owned(), 1.5), ("reserve_b".to_owned(), 4.0)]);
        let quiet = step(1, "trade", 2, 3);
        assert_eq!(
            flow_metric_lines(&[first, quiet]),
            ["riptide sim flow_metrics 0 reserve_a=1.5 reserve_b=4"]
        );
    }

    #[test]
    fn replay_log_places_each_transaction_under_its_tick() {
        let tx_log = [
            tx("create_amm", true),
            tx("deposit_liquidity", true),
            tx("donate", true),
            tx("deposit_liquidity", false),
            tx("oracle_update", true),
            tx("withdraw_liquidity", true),
            tx("end_snapshot", true),
        ];
        let trace = [step(0, "attack", 1, 4), step(1, "exit", 5, 6)];
        let lines = replay_log_lines(&tx_log, &trace);
        let ticks: Vec<&str> = lines
            .iter()
            .filter(|line| line.starts_with("riptide sim tick "))
            .map(String::as_str)
            .collect();
        assert_eq!(
            ticks,
            [
                "riptide sim tick init",
                "riptide sim tick 0 flow=attack",
                "riptide sim tick after 0",
                "riptide sim tick 1 flow=exit",
                "riptide sim tick end",
            ]
        );
        assert_eq!(lines[0], "riptide sim tick init");
        assert_eq!(
            lines[1],
            "tx label=create_amm ok=true signature=sig compute_units=100"
        );
        assert!(lines.contains(&"  error=custom program error: 0x1772".to_owned()));
    }

    #[test]
    fn replay_signal_lines_name_parameters_metrics_and_fires() {
        let mut world = World::default();
        world.record_parameter("donation_multiple", 10.0);
        world.record_metric("victim_loss_bps", 90.5);
        world.record_invariant_fire("victim_rounding_loss_below_10_bps");
        assert_eq!(
            replay_signal_lines(&world),
            [
                "riptide sim parameter donation_multiple=10",
                "riptide sim metric victim_loss_bps=90.5",
                "riptide sim invariant_fire victim_rounding_loss_below_10_bps",
            ]
        );
    }

    #[derive(Default)]
    struct CounterSim {
        world: World,
        hits: u64,
    }

    #[riptide_sim]
    impl CounterSim {
        #[init]
        fn init(&mut self) {
            self.hits = 0;
        }

        #[flow(weight = 100)]
        fn only_flow(&mut self) {
            self.hits += 1;
        }

        #[end]
        fn end(&mut self) -> Result<()> {
            anyhow::ensure!(self.hits == 3, "expected three flow calls");
            Ok(())
        }
    }

    #[test]
    fn runner_dispatches_weighted_flows() {
        let config = RunnerConfig {
            flows_per_iteration: 3,
            ..RunnerConfig::default()
        };
        SimulationRunner::<CounterSim>::new(config).run().unwrap();
    }

    #[test]
    fn runner_writes_stable_json_artifact() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            iterations: 2,
            flows_per_iteration: 3,
            out_dir: Some(out_dir.clone()),
            ..RunnerConfig::default()
        };

        SimulationRunner::<CounterSim>::new(config).run().unwrap();

        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["schema_version"], 1);
        assert_eq!(value["trace_schema_version"], 1);
        assert_eq!(value["status"], "passed");
        assert_eq!(
            value["sweep_axes"],
            serde_json::json!([]),
            "a run that sweeps nothing says so"
        );
        assert_eq!(value["totals"]["iterations"], 2);
        assert_eq!(value["totals"]["flows"], 6);
        assert_eq!(value["iterations"][0]["flow_counts"]["only_flow"], 3);
        assert!(value["iterations"][0]["first_failing_flow_step"].is_null());
        assert!(value["iterations"][0]["first_failure"].is_null());
        let trace = value["iterations"][0]["flow_trace"].as_array().unwrap();
        assert_eq!(trace.len(), 3);
        assert_eq!(trace[0]["step_index"], 0);
        assert_eq!(trace[0]["flow_index"], 0);
        assert_eq!(trace[0]["flow_name"], "only_flow");
        assert_eq!(trace[0]["tx_log_start"], 0);
        assert_eq!(trace[0]["tx_log_end"], 0);
        assert_eq!(trace[0]["service_ticks_before"], 0);
        assert_eq!(trace[0]["service_ticks_after"], 0);
        assert_eq!(trace[0]["status"], "passed");
        assert_eq!(trace[0]["expected_errors"], 0);
        assert_eq!(trace[0]["unexpected_errors"], 0);
        assert!(trace[0]["failure_message"].is_null());

        // Additive sweep fields are omitted when empty so non-sweep artifacts
        // serialize byte-identically (trace_schema_version stays 1).
        let iteration0 = value["iterations"][0].as_object().unwrap();
        assert!(!iteration0.contains_key("parameters"));
        assert!(!iteration0.contains_key("metrics"));
        assert!(!iteration0.contains_key("invariant_fires"));

        let _ = fs::remove_dir_all(out_dir);
    }

    #[derive(Default)]
    struct SweepSim {
        world: World,
    }

    #[riptide_sim]
    impl SweepSim {
        #[init]
        fn init(&mut self) {}

        #[flow(weight = 100)]
        fn record_shock(&mut self) -> Result<()> {
            // Read the injected sweep coordinate and turn it into recorded
            // outcome signal: high shock => an error-severity invariant fire.
            let shock = self.world.sweep_value("rate_shock_bps").unwrap_or(0.0);
            self.world.record_metric("bad_debt", shock * 2.0);
            if shock >= 300.0 {
                self.world.record_invariant_fire("solvency");
            }
            Ok(())
        }

        #[end]
        fn end(&mut self) -> Result<()> {
            Ok(())
        }
    }

    #[test]
    fn runner_sweep_populates_every_cell() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            flows_per_iteration: 1,
            out_dir: Some(out_dir.clone()),
            sweep: Some(SweepConfig::single(
                "rate_shock_bps",
                vec![0.0, 100.0, 300.0, 500.0],
                3,
            )),
            ..RunnerConfig::default()
        };

        SimulationRunner::<SweepSim>::new(config).run().unwrap();

        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        // 4 values x 3 seeds = 12 iterations, all retained (no break on fail).
        assert_eq!(value["totals"]["iterations"], 12);
        assert_eq!(value["sweep_axes"], serde_json::json!(["rate_shock_bps"]));
        assert_eq!(value["status"], "passed");
        let iterations = value["iterations"].as_array().unwrap();
        assert_eq!(iterations.len(), 12);
        // Each iteration carries the active swept coordinate.
        assert_eq!(iterations[0]["parameters"]["rate_shock_bps"], 0.0);
        assert_eq!(iterations[3]["parameters"]["rate_shock_bps"], 100.0);
        assert_eq!(iterations[6]["parameters"]["rate_shock_bps"], 300.0);
        assert_eq!(iterations[11]["parameters"]["rate_shock_bps"], 500.0);
        // Recorded metric scales with the coordinate.
        assert_eq!(iterations[6]["metrics"]["bad_debt"], 600.0);
        // High-shock cells record the solvency invariant fire; low-shock don't.
        // This is surface-level economic failure signal, distinct from an
        // engine error: the iteration still runs to completion ("passed").
        assert_eq!(iterations[6]["invariant_fires"][0], "solvency");
        assert_eq!(iterations[6]["status"], "passed");
        assert!(iterations[0]
            .as_object()
            .unwrap()
            .get("invariant_fires")
            .is_none());

        let _ = fs::remove_dir_all(out_dir);
    }

    /// The cross-product decode is unit-testable without running a simulation:
    /// a single-axis sweep must reproduce the linear value sequence exactly
    /// (backward-compat), and a 2-axis sweep must enumerate the full grid with
    /// axis 0 outermost, the last axis fastest, and the seed replicate innermost.
    #[test]
    fn sweep_single_axis_coordinate_matches_linear_sequence() {
        let sweep = SweepConfig::single("rate_shock_bps", vec![0.0, 100.0, 300.0, 500.0], 3);
        assert_eq!(sweep.total_iterations(), 12);
        // value 0's 3 replicates, then value 1's, ... — identical to a linear
        // single-parameter sweep.
        let expected = [
            0.0, 0.0, 0.0, 100.0, 100.0, 100.0, 300.0, 300.0, 300.0, 500.0, 500.0, 500.0,
        ];
        for (iteration, want) in expected.iter().enumerate() {
            let coordinate = sweep.coordinate_for(iteration as u64);
            assert_eq!(coordinate, vec![("rate_shock_bps", *want)]);
        }
    }

    #[test]
    fn sweep_two_axis_coordinate_enumerates_cross_product() {
        // axis 0: rate_shock_bps in {0, 300} (outermost)
        // axis 1: collateral_ratio in {1.2, 1.5, 2.0} (fastest among axes)
        // seeds_per_value = 2 (innermost overall)
        let sweep = SweepConfig {
            axes: vec![
                SweepAxis {
                    name: "rate_shock_bps".to_owned(),
                    values: vec![0.0, 300.0],
                },
                SweepAxis {
                    name: "collateral_ratio".to_owned(),
                    values: vec![1.2, 1.5, 2.0],
                },
            ],
            seeds_per_value: 2,
        };
        // 2 x 3 coordinates x 2 seed replicates = 12 iterations.
        assert_eq!(sweep.total_iterations(), 12);

        // The 6 cross-product coordinates, each repeated for its 2 seed
        // replicates: rate_shock outermost, collateral_ratio fastest.
        let expected_coordinates = [
            (0.0, 1.2),
            (0.0, 1.5),
            (0.0, 2.0),
            (300.0, 1.2),
            (300.0, 1.5),
            (300.0, 2.0),
        ];
        for (coordinate_index, (shock, ratio)) in expected_coordinates.iter().enumerate() {
            for replicate in 0..2u64 {
                let iteration = coordinate_index as u64 * 2 + replicate;
                let coordinate = sweep.coordinate_for(iteration);
                assert_eq!(
                    coordinate,
                    vec![("rate_shock_bps", *shock), ("collateral_ratio", *ratio)],
                    "iteration {iteration} (coordinate {coordinate_index}, replicate {replicate})"
                );
            }
        }
    }

    /// A full 2-axis run records EVERY axis on EVERY iteration — the
    /// load-bearing invariant for the downstream cartography producer, whose
    /// `placeRun` drops any run missing a value for any declared axis.
    #[test]
    fn runner_two_axis_sweep_records_every_axis_per_iteration() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            flows_per_iteration: 1,
            out_dir: Some(out_dir.clone()),
            sweep: Some(SweepConfig {
                axes: vec![
                    SweepAxis {
                        name: "rate_shock_bps".to_owned(),
                        values: vec![0.0, 300.0],
                    },
                    SweepAxis {
                        name: "collateral_ratio".to_owned(),
                        values: vec![1.2, 1.5, 2.0],
                    },
                ],
                seeds_per_value: 2,
            }),
            ..RunnerConfig::default()
        };

        SimulationRunner::<SweepSim>::new(config).run().unwrap();

        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["totals"]["iterations"], 12);
        assert_eq!(value["status"], "passed");
        let iterations = value["iterations"].as_array().unwrap();
        assert_eq!(iterations.len(), 12);

        // Every iteration records BOTH axes, even though the flow only reads
        // rate_shock_bps — collateral_ratio rides along unread.
        for (index, iteration) in iterations.iter().enumerate() {
            let params = iteration["parameters"].as_object().unwrap();
            assert!(
                params.contains_key("rate_shock_bps"),
                "iteration {index} missing rate_shock_bps"
            );
            assert!(
                params.contains_key("collateral_ratio"),
                "iteration {index} missing collateral_ratio"
            );
        }

        // Spot-check the cross-product layout in the artifact: rate_shock
        // outermost, collateral_ratio fastest, seed replicate innermost.
        assert_eq!(iterations[0]["parameters"]["rate_shock_bps"], 0.0);
        assert_eq!(iterations[0]["parameters"]["collateral_ratio"], 1.2);
        assert_eq!(iterations[2]["parameters"]["collateral_ratio"], 1.5);
        assert_eq!(iterations[6]["parameters"]["rate_shock_bps"], 300.0);
        assert_eq!(iterations[6]["parameters"]["collateral_ratio"], 1.2);
        assert_eq!(iterations[11]["parameters"]["rate_shock_bps"], 300.0);
        assert_eq!(iterations[11]["parameters"]["collateral_ratio"], 2.0);

        // The shock axis still drives the recorded failure signal: high-shock
        // cells fire solvency, low-shock cells don't — independent of the
        // unread collateral_ratio axis.
        assert!(iterations[0]
            .as_object()
            .unwrap()
            .get("invariant_fires")
            .is_none());
        assert_eq!(iterations[6]["invariant_fires"][0], "solvency");

        let _ = fs::remove_dir_all(out_dir);
    }

    struct NoopService;

    impl crate::Service for NoopService {
        fn tick(&mut self, _world: &mut World) {}
    }

    #[derive(Default)]
    struct ServiceTickSim {
        world: World,
    }

    #[riptide_sim]
    impl ServiceTickSim {
        #[init]
        fn init(&mut self) {
            self.world.add_service(NoopService);
        }

        #[flow(weight = 100)]
        fn step(&mut self) {}

        #[end]
        fn end(&mut self) {}
    }

    #[test]
    fn runner_trace_records_service_tick_offsets() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            flows_per_iteration: 2,
            out_dir: Some(out_dir.clone()),
            ..RunnerConfig::default()
        };

        SimulationRunner::<ServiceTickSim>::new(config)
            .run()
            .unwrap();

        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        let trace = value["iterations"][0]["flow_trace"].as_array().unwrap();
        assert_eq!(trace[0]["service_ticks_before"], 0);
        assert_eq!(trace[0]["service_ticks_after"], 1);
        assert_eq!(trace[1]["service_ticks_before"], 1);
        assert_eq!(trace[1]["service_ticks_after"], 2);
        assert_eq!(value["iterations"][0]["service_ticks"], 2);

        let _ = fs::remove_dir_all(out_dir);
    }

    #[derive(Default)]
    struct FailingSim {
        world: World,
    }

    #[riptide_sim]
    impl FailingSim {
        #[init]
        fn init(&mut self) {}

        #[flow(weight = 100)]
        fn failing_flow(&mut self) -> Result<()> {
            anyhow::bail!("intentional flow failure")
        }

        #[end]
        fn end(&mut self) {}
    }

    #[test]
    fn runner_retains_failing_seed_in_artifact() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            iterations: 3,
            flows_per_iteration: 1,
            out_dir: Some(out_dir.clone()),
            ..RunnerConfig::default()
        };

        let error = SimulationRunner::<FailingSim>::new(config)
            .run()
            .unwrap_err()
            .to_string();
        assert!(error.contains("intentional flow failure"));

        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["status"], "failed");
        assert!(value["retained_failing_seed"].as_str().unwrap().len() >= 64);
        assert!(fs::read_to_string(out_dir.join("failing-seed.txt"))
            .unwrap()
            .contains(value["retained_failing_seed"].as_str().unwrap()));
        let trace = value["iterations"][0]["flow_trace"].as_array().unwrap();
        assert_eq!(trace.len(), 1);
        assert_eq!(trace[0]["step_index"], 0);
        assert_eq!(trace[0]["flow_index"], 0);
        assert_eq!(trace[0]["flow_name"], "failing_flow");
        assert_eq!(trace[0]["status"], "returned_error");
        assert_eq!(trace[0]["tx_log_start"], 0);
        assert_eq!(trace[0]["tx_log_end"], 0);
        assert_eq!(trace[0]["service_ticks_before"], 0);
        assert_eq!(trace[0]["service_ticks_after"], 0);
        assert!(trace[0]["failure_message"]
            .as_str()
            .unwrap()
            .contains("intentional flow failure"));
        assert_eq!(value["iterations"][0]["first_failing_flow_step"], trace[0]);
        assert_eq!(value["iterations"][0]["first_failure"]["stage"], "flow");
        assert_eq!(
            value["iterations"][0]["first_failure"]["status"],
            "returned_error"
        );
        assert_eq!(value["iterations"][0]["first_failure"]["step_index"], 0);
        assert_eq!(value["iterations"][0]["first_failure"]["flow_index"], 0);
        assert_eq!(
            value["iterations"][0]["first_failure"]["flow_name"],
            "failing_flow"
        );

        let _ = fs::remove_dir_all(out_dir);
    }

    #[derive(Default)]
    struct ReplayTraceSim {
        world: World,
        fragile_hits: u64,
    }

    #[riptide_sim]
    impl ReplayTraceSim {
        #[init]
        fn init(&mut self) {
            self.fragile_hits = 0;
        }

        #[flow(weight = 0)]
        fn skipped(&mut self) {}

        #[flow(weight = 100)]
        fn fragile(&mut self) -> Result<()> {
            self.fragile_hits = self.fragile_hits.saturating_add(1);
            anyhow::ensure!(
                self.fragile_hits < 2,
                "fragile replay failure on second hit"
            );
            Ok(())
        }

        #[end]
        fn end(&mut self) {}
    }

    #[test]
    fn runner_replay_sequence_preserves_traced_counts_and_failure_step() {
        let original_dir = unique_temp_dir();
        let original_config = RunnerConfig {
            flows_per_iteration: 3,
            out_dir: Some(original_dir.clone()),
            ..RunnerConfig::default()
        };

        let original_error = SimulationRunner::<ReplayTraceSim>::new(original_config)
            .run()
            .unwrap_err()
            .to_string();
        assert!(original_error.contains("fragile replay failure on second hit"));

        let original_raw = fs::read_to_string(original_dir.join("guided-sim-run.json")).unwrap();
        let original_value: Value = serde_json::from_str(&original_raw).unwrap();
        let original_trace = original_value["iterations"][0]["flow_trace"]
            .as_array()
            .unwrap();
        let replay_sequence = original_trace
            .iter()
            .map(|step| step["flow_index"].as_u64().unwrap() as usize)
            .collect::<Vec<_>>();
        assert_eq!(replay_sequence, vec![1, 1]);

        let replay_dir = unique_temp_dir();
        let replay_config = RunnerConfig {
            flows_per_iteration: replay_sequence.len() as u64,
            out_dir: Some(replay_dir.clone()),
            ..RunnerConfig::default()
        };
        let replay_error = SimulationRunner::<ReplayTraceSim>::new_with_replay_flow_sequence(
            replay_config,
            replay_sequence,
        )
        .run()
        .unwrap_err()
        .to_string();
        assert!(replay_error.contains("fragile replay failure on second hit"));

        let replay_raw = fs::read_to_string(replay_dir.join("guided-sim-run.json")).unwrap();
        let replay_value: Value = serde_json::from_str(&replay_raw).unwrap();
        assert_eq!(
            replay_value["iterations"][0]["flow_counts"],
            original_value["iterations"][0]["flow_counts"]
        );
        assert_eq!(
            replay_value["iterations"][0]["first_failing_flow_step"],
            original_value["iterations"][0]["first_failing_flow_step"]
        );

        let _ = fs::remove_dir_all(original_dir);
        let _ = fs::remove_dir_all(replay_dir);
    }

    #[test]
    fn runner_replay_rejects_bad_flow_index() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            out_dir: Some(out_dir.clone()),
            ..RunnerConfig::default()
        };

        let error = SimulationRunner::<CounterSim>::new_with_replay_flow_sequence(config, vec![1])
            .run()
            .unwrap_err()
            .to_string();
        assert!(error.contains("replay flow index 1 at step 0 is out of range"));

        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        let first_failure = &value["iterations"][0]["first_failure"];
        assert_eq!(first_failure["stage"], "flow_selection");
        assert_eq!(first_failure["status"], "returned_error");
        assert_eq!(first_failure["step_index"], 0);
        assert!(first_failure["failure_message"]
            .as_str()
            .unwrap()
            .contains("replay flow index 1 at step 0 is out of range"));

        let _ = fs::remove_dir_all(out_dir);
    }

    #[derive(Default)]
    struct ExpectedErrorSim {
        world: World,
    }

    #[riptide_sim]
    impl ExpectedErrorSim {
        #[init]
        fn init(&mut self) {}

        #[flow(weight = 100)]
        fn expected_error_flow(&mut self) -> Result<()> {
            let recipient = Pubkey::new_from_array([12; 32]);
            let ix = transfer(&self.world.admin_pubkey(), &recipient, u64::MAX);
            self.world
                .process_transaction_expect_error(&[ix], Some("too_large_transfer"))?;
            Ok(())
        }

        #[end]
        fn end(&mut self) {}
    }

    #[test]
    fn runner_trace_summarizes_expected_error_outcomes() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            out_dir: Some(out_dir.clone()),
            ..RunnerConfig::default()
        };

        SimulationRunner::<ExpectedErrorSim>::new(config)
            .run()
            .unwrap();

        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        let trace = &value["iterations"][0]["flow_trace"][0];
        assert_eq!(trace["status"], "passed");
        assert_eq!(trace["tx_log_start"], 0);
        assert_eq!(trace["tx_log_end"], 1);
        assert_eq!(trace["expected_errors"], 1);
        assert_eq!(trace["unexpected_errors"], 0);
        assert!(value["iterations"][0]["first_failing_flow_step"].is_null());
        assert!(value["iterations"][0]["first_failure"].is_null());

        let _ = fs::remove_dir_all(out_dir);
    }

    #[derive(Default)]
    struct PanickingSim {
        world: World,
    }

    #[riptide_sim]
    impl PanickingSim {
        #[init]
        fn init(&mut self) {}

        #[flow(weight = 100)]
        fn panicking_flow(&mut self) {
            panic!("intentional flow panic");
        }

        #[end]
        fn end(&mut self) {}
    }

    #[test]
    fn runner_trace_records_first_failing_step_for_panic() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            out_dir: Some(out_dir.clone()),
            ..RunnerConfig::default()
        };

        let error = SimulationRunner::<PanickingSim>::new(config)
            .run()
            .unwrap_err()
            .to_string();
        assert!(error.contains("simulation panicked: intentional flow panic"));

        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["status"], "failed");
        assert_eq!(value["totals"]["panics"], 1);
        assert_eq!(value["iterations"][0]["status"], "panic");
        assert_eq!(value["iterations"][0]["panic"], true);
        let trace = value["iterations"][0]["flow_trace"].as_array().unwrap();
        assert_eq!(trace.len(), 1);
        assert_eq!(trace[0]["flow_name"], "panicking_flow");
        assert_eq!(trace[0]["status"], "panic");
        assert!(trace[0]["failure_message"]
            .as_str()
            .unwrap()
            .contains("intentional flow panic"));
        assert_eq!(value["iterations"][0]["first_failing_flow_step"], trace[0]);
        assert_eq!(value["iterations"][0]["first_failure"]["stage"], "flow");
        assert_eq!(value["iterations"][0]["first_failure"]["status"], "panic");
        assert_eq!(
            value["iterations"][0]["first_failure"]["failure_message"],
            trace[0]["failure_message"]
        );

        let _ = fs::remove_dir_all(out_dir);
    }

    const COLLATERAL_OFFSET: usize = 8;

    #[derive(Default)]
    struct FiringSim {
        world: World,
        vault: Pubkey,
        decoy: Pubkey,
    }

    impl FiringSim {
        fn install(&mut self, collateral: u64) -> Result<Pubkey> {
            let key = Pubkey::new_unique();
            let mut data = vec![0u8; 16];
            data[COLLATERAL_OFFSET..].copy_from_slice(&collateral.to_le_bytes());
            self.world.set_account(
                key,
                solana_account::Account {
                    lamports: 1_000_000,
                    data,
                    owner: Pubkey::new_unique(),
                    executable: false,
                    rent_epoch: 0,
                },
            )?;
            Ok(key)
        }

        fn collateral(&self, key: &Pubkey) -> u128 {
            self.world
                .get_account(key)
                .map(|account| {
                    u64::from_le_bytes(account.data[COLLATERAL_OFFSET..].try_into().unwrap())
                })
                .unwrap_or(0) as u128
        }
    }

    #[riptide_sim]
    impl FiringSim {
        #[init]
        fn init(&mut self) -> Result<()> {
            self.vault = self.install(100)?;
            self.decoy = self.install(100)?;
            Ok(())
        }

        #[flow]
        fn noop(&mut self) {}

        #[end]
        fn end(&mut self) -> Result<()> {
            let ctx = crate::ContextBuilder::new()
                .u128("collateral", self.collateral(&self.vault))
                .u128("decoy_collateral", self.collateral(&self.decoy))
                .build();
            let mut descriptor = crate::kernel::semantics::SemanticsDescriptor::new();
            for (name, expr) in [
                ("backed", "collateral >= 1"),
                ("misread", "decoy_collateral >= 1"),
                ("always_broken", "collateral >= 1000"),
                ("unreachable", "collateral >= 1"),
            ] {
                descriptor.invariant(name, expr, crate::kernel::semantics::Severity::Error)?;
            }
            crate::run_expression_invariants(&mut self.world, &descriptor, &ctx, 0)
        }

        #[violations]
        fn violations(&mut self) -> Vec<FiringCheck> {
            let zero_vault = || crate::Violation::zero_field(self.vault, COLLATERAL_OFFSET, 8);
            vec![
                FiringCheck::new("backed", zero_vault()),
                FiringCheck::new("misread", zero_vault()),
                FiringCheck::new("always_broken", zero_vault()),
                FiringCheck::new(
                    "unreachable",
                    crate::Violation::zero_field(Pubkey::new_unique(), 0, 8),
                ),
            ]
        }
    }

    /// A level that dips below 1 after the second flow and is back after the
    /// third: only a check after every step can see it.
    #[derive(Default)]
    struct StepSim {
        world: World,
        step: usize,
        level: u128,
    }

    #[riptide_sim]
    impl StepSim {
        #[init]
        fn init(&mut self) {}

        #[flow]
        fn shift(&mut self) {
            self.level = [1, 0, 1, 1][self.step % 4];
            self.step += 1;
        }

        #[end]
        fn end(&mut self) -> Result<()> {
            Ok(())
        }

        #[check]
        fn check_step(&mut self, step: u64) -> Result<()> {
            if self.level > 1 {
                anyhow::bail!("level {} is not a level", self.level);
            }
            let mut descriptor = crate::kernel::semantics::SemanticsDescriptor::new();
            descriptor.invariant(
                "level_floor",
                "level >= 1",
                crate::kernel::semantics::Severity::Error,
            )?;
            let ctx = crate::ContextBuilder::new()
                .u128("level", self.level)
                .build();
            crate::check_semantics_step(&mut self.world, &descriptor, &[], ctx, step)
        }
    }

    #[test]
    fn a_breach_between_flows_is_recorded_with_its_step_and_recovery_and_the_run_goes_on() {
        let runner = SimulationRunner::<StepSim>::new(RunnerConfig {
            flows_per_iteration: 4,
            ..RunnerConfig::default()
        });
        let run = runner.run_iteration(0, [7; 32], None);
        assert_eq!(run.error, None);
        let artifact = serde_json::to_value(&run.artifact).unwrap();
        assert_eq!(artifact["status"], "passed");
        assert_eq!(artifact["dispatched_flows"], 4);
        assert_eq!(
            artifact["invariant_fires"],
            serde_json::json!(["level_floor"])
        );
        assert_eq!(
            artifact["step_checked_invariants"],
            serde_json::json!(["level_floor"])
        );
        assert_eq!(
            artifact["invariant_steps"],
            serde_json::json!([
                { "invariant": "level_floor", "step": 1, "outcome": "breached" },
                { "invariant": "level_floor", "step": 2, "outcome": "held" }
            ])
        );
    }

    /// Services that empty and refill the level a step check reads, which
    /// lives in the world's metrics so a service can change it.
    struct Drain;
    struct Refill;

    impl crate::Service for Drain {
        fn tick(&mut self, world: &mut World) {
            world.record_metric("level", 0.0);
        }
    }

    impl crate::Service for Refill {
        fn tick(&mut self, world: &mut World) {
            world.record_metric("level", 1.0);
        }
    }

    #[test]
    fn a_break_one_service_makes_and_the_next_repairs_is_recorded_after_that_service() {
        #[derive(Default)]
        struct ServiceStepSim {
            world: World,
        }

        #[riptide_sim]
        impl ServiceStepSim {
            #[init]
            fn init(&mut self) {
                self.world.record_metric("level", 1.0);
                self.world.add_service(Drain);
                self.world.add_service(Refill);
            }

            #[flow]
            fn hold(&mut self) {}

            #[end]
            fn end(&mut self) -> Result<()> {
                Ok(())
            }

            #[check]
            fn check_step(&mut self, step: u64) -> Result<()> {
                let level = self.world.iteration_metrics()["level"] as u128;
                let mut descriptor = crate::kernel::semantics::SemanticsDescriptor::new();
                descriptor.invariant(
                    "level_floor",
                    "level >= 1",
                    crate::kernel::semantics::Severity::Error,
                )?;
                let ctx = crate::ContextBuilder::new().u128("level", level).build();
                crate::check_semantics_step(&mut self.world, &descriptor, &[], ctx, step)
            }
        }

        let runner = SimulationRunner::<ServiceStepSim>::new(RunnerConfig {
            flows_per_iteration: 1,
            ..RunnerConfig::default()
        });
        let run = runner.run_iteration(0, [7; 32], None);
        assert_eq!(run.error, None);
        let artifact = serde_json::to_value(&run.artifact).unwrap();
        assert_eq!(artifact["service_ticks"], 2);
        assert_eq!(
            artifact["invariant_fires"],
            serde_json::json!(["level_floor"])
        );
        assert_eq!(
            artifact["invariant_steps"],
            serde_json::json!([
                { "invariant": "level_floor", "step": 0, "outcome": "breached", "service": "Drain" },
                { "invariant": "level_floor", "step": 0, "outcome": "held", "service": "Refill" }
            ])
        );
    }

    #[test]
    fn a_step_check_that_errors_fails_that_step() {
        #[derive(Default)]
        struct BrokenCheck {
            world: World,
            inner: StepSim,
        }

        #[riptide_sim]
        impl BrokenCheck {
            #[init]
            fn init(&mut self) {}

            #[flow]
            fn shift(&mut self) {
                self.inner.level = 7;
            }

            #[end]
            fn end(&mut self) -> Result<()> {
                Ok(())
            }

            #[check]
            fn check_step(&mut self, step: u64) -> Result<()> {
                self.inner.check_step(step)
            }
        }

        let runner = SimulationRunner::<BrokenCheck>::new(RunnerConfig {
            flows_per_iteration: 2,
            ..RunnerConfig::default()
        });
        let run = runner.run_iteration(0, [7; 32], None);
        assert_eq!(run.error.as_deref(), Some("level 7 is not a level"));
        let artifact = serde_json::to_value(&run.artifact).unwrap();
        assert_eq!(artifact["dispatched_flows"], 1);
        assert_eq!(artifact["flow_trace"][0]["status"], "returned_error");
    }

    #[test]
    fn firing_check_reports_each_declared_invariant() {
        let report = SimulationRunner::<FiringSim>::new(RunnerConfig::default())
            .firing_check()
            .unwrap();
        assert_eq!(report.seed, seed_to_hex(&iteration_seed([0x52; 32], 0)));
        assert_eq!(report.flows_per_iteration, 1);
        let results = report
            .invariants
            .iter()
            .map(|outcome| (outcome.invariant.as_str(), outcome.result))
            .collect::<Vec<_>>();
        assert_eq!(
            results,
            [
                ("backed", FiringResult::Fired),
                ("misread", FiringResult::DidNotFire),
                ("always_broken", FiringResult::DidNotFire),
                ("unreachable", FiringResult::DidNotFire),
            ]
        );
        assert_eq!(report.invariants[0].detail, None);
        assert!(report.invariants[0]
            .violation
            .starts_with("zero 8 byte(s) at offset 8 of "));
        assert_eq!(report.invariants[1].detail, None);
        assert_eq!(
            report.invariants[2].detail.as_deref(),
            Some("the invariant fires without the injection")
        );
        assert!(report.invariants[3]
            .detail
            .as_deref()
            .unwrap()
            .starts_with("the violation could not be applied: account "));
    }

    #[derive(Default)]
    struct FlowJudgedSim {
        world: World,
    }

    #[riptide_sim]
    impl FlowJudgedSim {
        #[init]
        fn init(&mut self) {}

        #[flow]
        fn attack(&mut self) {
            self.world.record_invariant_fire("attack_unprofitable");
        }

        #[end]
        fn end(&mut self) -> Result<()> {
            Ok(())
        }

        #[violations]
        fn violations(&mut self) -> Vec<FiringCheck> {
            vec![FiringCheck::new(
                "attack_unprofitable",
                crate::Violation::custom("credit the attacker", |_| Ok(())),
            )]
        }
    }

    #[test]
    fn firing_check_names_an_invariant_judged_inside_a_flow() {
        let report = SimulationRunner::<FlowJudgedSim>::new(RunnerConfig::default())
            .firing_check()
            .unwrap();
        let outcome = &report.invariants[0];
        assert_eq!(outcome.result, FiringResult::DidNotFire);
        assert!(
            outcome
                .detail
                .as_deref()
                .unwrap()
                .contains("judge it in the end-of-run check"),
            "{:?}",
            outcome.detail
        );
    }

    #[test]
    fn firing_check_without_declarations_reports_no_invariants() {
        let report = SimulationRunner::<CounterSim>::new(RunnerConfig::default())
            .firing_check()
            .unwrap();
        assert!(report.invariants.is_empty());
    }

    #[test]
    fn firing_check_stops_when_a_flow_fails_before_the_injection() {
        let error = SimulationRunner::<FailingSim>::new(RunnerConfig::default())
            .firing_check()
            .unwrap_err()
            .to_string();
        assert!(error.contains("before the Firing Check"), "{error}");
    }

    #[derive(Default)]
    struct EndFailingSim {
        world: World,
    }

    #[riptide_sim]
    impl EndFailingSim {
        #[init]
        fn init(&mut self) {}

        #[flow(weight = 100)]
        fn passing_flow(&mut self) {}

        #[end]
        fn end(&mut self) -> Result<()> {
            anyhow::bail!("intentional end failure")
        }
    }

    #[test]
    fn runner_trace_records_first_failure_for_end_error() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            out_dir: Some(out_dir.clone()),
            ..RunnerConfig::default()
        };

        let error = SimulationRunner::<EndFailingSim>::new(config)
            .run()
            .unwrap_err()
            .to_string();
        assert!(error.contains("intentional end failure"));

        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["status"], "failed");
        assert_eq!(value["iterations"][0]["flow_trace"][0]["status"], "passed");
        assert!(value["iterations"][0]["first_failing_flow_step"].is_null());
        let first_failure = &value["iterations"][0]["first_failure"];
        assert_eq!(first_failure["stage"], "end");
        assert_eq!(first_failure["status"], "returned_error");
        assert!(first_failure["step_index"].is_null());
        assert!(first_failure["flow_index"].is_null());
        assert!(first_failure["flow_name"].is_null());
        assert!(first_failure["failure_message"]
            .as_str()
            .unwrap()
            .contains("intentional end failure"));

        let _ = fs::remove_dir_all(out_dir);
    }

    #[derive(Default)]
    struct EndPanickingSim {
        world: World,
    }

    #[riptide_sim]
    impl EndPanickingSim {
        #[init]
        fn init(&mut self) {}

        #[flow(weight = 100)]
        fn passing_flow(&mut self) {}

        #[end]
        fn end(&mut self) {
            panic!("intentional end panic");
        }
    }

    #[test]
    fn runner_trace_records_first_failure_for_end_panic() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            out_dir: Some(out_dir.clone()),
            ..RunnerConfig::default()
        };

        let error = SimulationRunner::<EndPanickingSim>::new(config)
            .run()
            .unwrap_err()
            .to_string();
        assert!(error.contains("simulation panicked: intentional end panic"));

        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["status"], "failed");
        assert_eq!(value["iterations"][0]["status"], "panic");
        assert_eq!(value["iterations"][0]["flow_trace"][0]["status"], "passed");
        assert!(value["iterations"][0]["first_failing_flow_step"].is_null());
        let first_failure = &value["iterations"][0]["first_failure"];
        assert_eq!(first_failure["stage"], "end");
        assert_eq!(first_failure["status"], "panic");
        assert!(first_failure["failure_message"]
            .as_str()
            .unwrap()
            .contains("intentional end panic"));

        let _ = fs::remove_dir_all(out_dir);
    }

    #[derive(Default)]
    struct RegressionSim {
        world: World,
    }

    #[riptide_sim]
    impl RegressionSim {
        #[init]
        fn init(&mut self) -> Result<()> {
            let address = regression_address();
            self.world.set_account(
                address,
                Account {
                    lamports: 10,
                    data: b"stable-regression-state".to_vec(),
                    owner: Pubkey::new_from_array([8; 32]),
                    ..Default::default()
                },
            )?;
            self.world.configure_guided_artifacts(
                crate::bootstrap::MetricsConfig::default(),
                crate::bootstrap::RegressionConfig {
                    enabled: true,
                    accounts: vec![address.to_string()],
                    state_hashes: Vec::new(),
                },
            );
            Ok(())
        }

        #[flow(weight = 100)]
        fn noop(&mut self) {}

        #[end]
        fn end(&mut self) {}
    }

    #[test]
    fn runner_writes_regression_account_hashes() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            out_dir: Some(out_dir.clone()),
            ..RunnerConfig::default()
        };

        SimulationRunner::<RegressionSim>::new(config)
            .run()
            .unwrap();

        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        let address = regression_address().to_string();
        let hash = value["iterations"][0]["regression"]["account_hashes"][address.as_str()]
            .as_str()
            .unwrap();
        assert_eq!(hash.len(), 64);

        let _ = fs::remove_dir_all(out_dir);
    }

    #[derive(Default)]
    struct RegressionMismatchSim {
        world: World,
    }

    #[riptide_sim]
    impl RegressionMismatchSim {
        #[init]
        fn init(&mut self) -> Result<()> {
            let address = regression_address();
            self.world.set_account(
                address,
                Account {
                    lamports: 10,
                    data: b"stable-regression-state".to_vec(),
                    owner: Pubkey::new_from_array([8; 32]),
                    ..Default::default()
                },
            )?;
            self.world.configure_guided_artifacts(
                crate::bootstrap::MetricsConfig::default(),
                crate::bootstrap::RegressionConfig {
                    enabled: true,
                    accounts: vec![address.to_string()],
                    state_hashes: vec!["0".repeat(64)],
                },
            );
            Ok(())
        }

        #[flow(weight = 100)]
        fn noop(&mut self) {}

        #[end]
        fn end(&mut self) {}
    }

    #[test]
    fn runner_fails_on_regression_hash_mismatch() {
        let out_dir = unique_temp_dir();
        let config = RunnerConfig {
            out_dir: Some(out_dir.clone()),
            ..RunnerConfig::default()
        };

        let error = SimulationRunner::<RegressionMismatchSim>::new(config)
            .run()
            .unwrap_err()
            .to_string();

        assert!(error.contains("regression hash mismatch"));
        let raw = fs::read_to_string(out_dir.join("guided-sim-run.json")).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["status"], "failed");
        assert!(value["retained_failing_seed"].is_string());
        assert_eq!(value["iterations"][0]["flow_trace"][0]["status"], "passed");
        assert!(value["iterations"][0]["first_failing_flow_step"].is_null());
        let first_failure = &value["iterations"][0]["first_failure"];
        assert_eq!(first_failure["stage"], "regression");
        assert_eq!(first_failure["status"], "returned_error");
        assert!(first_failure["failure_message"]
            .as_str()
            .unwrap()
            .contains("regression hash mismatch"));

        let _ = fs::remove_dir_all(out_dir);
    }

    fn regression_address() -> Pubkey {
        Pubkey::new_from_array([7; 32])
    }

    static METRICS_ARTIFACT_PATH: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);

    #[derive(Default)]
    struct MetricsFilenameSim {
        world: World,
    }

    #[riptide_sim]
    impl MetricsFilenameSim {
        #[init]
        fn init(&mut self) {
            let filename = METRICS_ARTIFACT_PATH
                .lock()
                .unwrap()
                .clone()
                .expect("test configured metrics artifact path");
            self.world.configure_guided_artifacts(
                crate::bootstrap::MetricsConfig {
                    enabled: true,
                    filename: Some(filename.display().to_string()),
                },
                crate::bootstrap::RegressionConfig::default(),
            );
        }

        #[flow(weight = 100)]
        fn noop(&mut self) {}

        #[end]
        fn end(&mut self) {}
    }

    #[test]
    fn runner_writes_metrics_filename_when_out_is_omitted() {
        let out_dir = unique_temp_dir();
        fs::create_dir_all(&out_dir).unwrap();
        let artifact_path = out_dir.join("guided-sim-metrics.json");
        *METRICS_ARTIFACT_PATH.lock().unwrap() = Some(artifact_path.clone());

        SimulationRunner::<MetricsFilenameSim>::new(RunnerConfig::default())
            .run()
            .unwrap();

        let raw = fs::read_to_string(&artifact_path).unwrap();
        let value: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(value["schema_version"], 1);
        assert_eq!(value["status"], "passed");

        *METRICS_ARTIFACT_PATH.lock().unwrap() = None;
        let _ = fs::remove_dir_all(out_dir);
    }

    fn unique_temp_dir() -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("riptide-sim-runner-{nanos}"))
    }
}
