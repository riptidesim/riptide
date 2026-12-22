// Adapted from Trident (MIT) — https://github.com/Ackee-Blockchain/trident

use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

use anyhow::{anyhow, bail, Context, Result};
use borsh::{to_vec, BorshDeserialize, BorshSerialize};
use litesvm::LiteSVM;
use serde::Serialize;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_clock::Clock;
use solana_sdk::{
    instruction::Instruction,
    pubkey::Pubkey,
    signature::{read_keypair_file, Keypair, Signer},
};
use solana_transaction::Transaction;

use crate::{
    bootstrap::{BootstrapReport, MetricsConfig, RegressionConfig},
    rng::RiptideRng,
    services::Service,
    spl::{
        associated_token_address, spl_mint_data, spl_token_2022_mint_data, spl_token_account_data,
        token_2022_program_id, token_program_id,
    },
    tx_error::{name_custom_error, ErrorNamer},
};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct TxOutcome {
    pub label: Option<String>,
    pub ok: bool,
    pub expected_error: bool,
    pub signature: String,
    pub error: Option<String>,
    pub logs: Vec<String>,
    pub compute_units_consumed: u64,
    /// The program-under-test instructions the transaction sent, by IDL name,
    /// whatever its label says: the evidence for which instructions a run
    /// exercised. Empty when no namer is registered.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub instructions: Vec<String>,
    /// Who the transaction was sent as: the persona acting when the executor
    /// sent it, or the name an author gave with `.actor(..)`. The evidence for
    /// which actors a run exercised.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor: Option<String>,
    /// The name of the custom error that refused the transaction, when the
    /// logs let it be named: the program's own error (from the IDL or Anchor's
    /// log) or a token program's `TokenError::..` raised through a CPI.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_name: Option<String>,
    /// For a refused transaction, whether an account check or the program's
    /// own logic refused it, and the account Anchor named.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refusal: Option<crate::tx_error::Refusal>,
}

/// Names a program-under-test instruction from its data, by discriminator.
pub type InstructionNamer = fn(&[u8]) -> Option<&'static str>;

pub struct World {
    svm: LiteSVM,
    program_id: Pubkey,
    admin: Keypair,
    signers: BTreeMap<Pubkey, Keypair>,
    tx_log: Vec<TxOutcome>,
    instruction_namer: Option<InstructionNamer>,
    error_namer: Option<ErrorNamer>,
    acting_as: Option<String>,
    services: Vec<Box<dyn Service>>,
    service_tick_count: u64,
    rng: RiptideRng,
    metrics_config: MetricsConfig,
    regression_config: RegressionConfig,
    /// Per-iteration swept-parameter coordinates recorded by the runner (and
    /// readable by flows via `sweep_value`). Surfaced in the guided-sim
    /// artifact so a parameter sweep can be cross-tabulated into a risk
    /// surface. Empty for non-sweep runs (omitted from the artifact).
    iteration_parameters: BTreeMap<String, f64>,
    /// Every axis `sweep_value` was asked for this iteration: a swept axis
    /// nothing reads leaves every coordinate the same sim.
    sweep_reads: RefCell<BTreeSet<String>>,
    /// The value each recipe `{ sweep = .. }` site gave this iteration, by
    /// axis and site: the read counts only if a site's value differs
    /// between coordinates.
    recipe_sweep_values: RefCell<BTreeMap<String, BTreeMap<String, u64>>>,
    /// Per-iteration outcome metrics a flow records (e.g. `bad_debt`,
    /// `liquidations`) for the risk-surface cell metrics. Empty by default.
    iteration_metrics: BTreeMap<String, f64>,
    /// Per-iteration error-severity invariant fires a flow records. A
    /// non-empty list marks the iteration as a surface `fail`. Empty by default.
    iteration_invariant_fires: Vec<String>,
    /// Per-iteration changes in what the checks after each flow step found,
    /// one entry each time an invariant's outcome differs from its last one
    /// (an invariant starts out holding). Empty when no step is checked.
    iteration_invariant_steps: Vec<InvariantStep>,
    /// The service the step check now running follows; `None` right after a flow.
    step_check_after: Option<&'static str>,
    /// Per-iteration invariants judged after at least one flow step, sorted:
    /// one here with no entry in `iteration_invariant_steps` held throughout.
    iteration_step_checked: Vec<String>,
    /// Per-iteration persona actions skipped before sending, by the
    /// instruction they would have sent: an account they read was gone.
    iteration_skips: BTreeMap<String, u64>,
    iteration_skip_reasons: BTreeMap<SkipReason, u64>,
    /// Each (actor, persona, key) a trigger compared at a decision this
    /// iteration, and whether the key had a value at any of them.
    iteration_trigger_observations: BTreeMap<(String, String, String), bool>,
    /// Every program loaded from a `.so`, by program id: what the run executed.
    loaded_programs: BTreeMap<String, LoadedProgram>,
    /// Every account snapshot file read or fetched, by path: the state it started from.
    loaded_snapshots: BTreeMap<String, LoadedSnapshot>,
}

/// What a check after one flow step found for one invariant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StepOutcome {
    Held,
    Breached,
    /// Not judged: an input was missing or a value it reads was undefined.
    Unavailable,
}

/// Why a persona action was skipped before sending: the account bound to
/// `missing` was gone, so `needed_for` could not be derived from it.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct SkipReason {
    pub instruction: String,
    pub persona: String,
    pub missing: String,
    pub needed_for: String,
    /// The recipe never gave this actor `missing` (no export, no binding),
    /// rather than the account having been closed.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unassigned: bool,
}

/// A trigger key an actor's persona compared this iteration, and whether it
/// had a value at any of those decisions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TriggerObservation {
    pub actor: String,
    pub persona: String,
    pub key: String,
    pub observed: bool,
}

/// A [`SkipReason`] and how many times this iteration it happened.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SkipCount {
    #[serde(flatten)]
    pub reason: SkipReason,
    pub count: u64,
}

/// A change in an invariant's outcome, at the flow step where it was seen:
/// right after the flow, or right after the named service that step ran.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InvariantStep {
    pub invariant: String,
    pub step: u64,
    pub outcome: StepOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
}

/// An account snapshot file the world loaded, from `[[sim.accounts]]` or a
/// `[[sim.fork]]` cache: its path (as [`LoadedProgram::path`]), the sha256 of
/// its bytes, and whether this load fetched it rather than read a cache.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LoadedSnapshot {
    pub path: String,
    pub sha256: String,
    #[serde(skip)]
    pub fetched: bool,
}

/// A program the world loaded from a `.so`: the path it was read from,
/// relative to the working directory when it is below a common ancestor, and
/// the sha256 of the bytes loaded.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LoadedProgram {
    pub path: String,
    pub sha256: String,
}

pub struct WorldTransactionBuilder<'world> {
    world: &'world mut World,
    instructions: Vec<Instruction>,
    label: Option<String>,
    actor: Option<String>,
    signer_pubkeys: Vec<Pubkey>,
    expectation: TxExpectation,
    exact_signers: bool,
    fee_payer: Option<Pubkey>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TxExpectation {
    Outcome,
    Success,
    Error,
}

impl World {
    pub fn new(program_id: Pubkey) -> Self {
        let admin = deterministic_admin_keypair();
        let mut svm = LiteSVM::new()
            .with_builtins()
            .with_sysvars()
            .with_lamports(AIRDROP_SUPPLY_LAMPORTS);
        svm.airdrop(&admin.pubkey(), 10_000_000_000)
            .expect("admin airdrop succeeds in LiteSVM");
        let mut signers = BTreeMap::new();
        signers.insert(admin.pubkey(), admin.insecure_clone());
        Self {
            svm,
            program_id,
            admin,
            signers,
            tx_log: Vec::new(),
            instruction_namer: None,
            error_namer: None,
            acting_as: None,
            services: Vec::new(),
            service_tick_count: 0,
            rng: RiptideRng::default(),
            metrics_config: MetricsConfig::default(),
            regression_config: RegressionConfig::default(),
            iteration_parameters: BTreeMap::new(),
            sweep_reads: RefCell::new(BTreeSet::new()),
            recipe_sweep_values: RefCell::new(BTreeMap::new()),
            iteration_metrics: BTreeMap::new(),
            iteration_invariant_fires: Vec::new(),
            iteration_invariant_steps: Vec::new(),
            step_check_after: None,
            iteration_step_checked: Vec::new(),
            iteration_skips: BTreeMap::new(),
            iteration_skip_reasons: BTreeMap::new(),
            iteration_trigger_observations: BTreeMap::new(),
            loaded_programs: BTreeMap::new(),
            loaded_snapshots: BTreeMap::new(),
        }
    }

    /// Record a swept-parameter coordinate for this iteration. The runner calls
    /// this to inject the active sweep value; flows read it back via
    /// `sweep_value`. Recorded into the guided-sim artifact for risk-surface
    /// axis placement. Deterministic: BTreeMap keeps keys sorted.
    pub fn record_parameter(&mut self, name: &str, value: f64) {
        self.iteration_parameters.insert(name.to_owned(), value);
    }

    /// Read back a swept-parameter coordinate the runner injected for this
    /// iteration (e.g. the active `rate_shock_bps`). Returns `None` outside a
    /// sweep or before the runner sets it.
    pub fn sweep_value(&self, name: &str) -> Option<f64> {
        self.sweep_reads.borrow_mut().insert(name.to_owned());
        self.iteration_parameters.get(name).copied()
    }

    /// The axes `sweep_value` was asked for this iteration, sorted.
    pub fn sweep_axes_read(&self) -> Vec<String> {
        self.sweep_reads.borrow().iter().cloned().collect()
    }

    /// The coordinate of `name` this iteration, for a recipe value: recorded
    /// as the value it gives (`record_recipe_sweep_value`), not as a read.
    pub(crate) fn sweep_coordinate(&self, name: &str) -> Option<f64> {
        self.iteration_parameters.get(name).copied()
    }

    pub(crate) fn record_recipe_sweep_value(&self, axis: &str, site: &str, value: u64) {
        self.recipe_sweep_values
            .borrow_mut()
            .entry(axis.to_owned())
            .or_default()
            .insert(site.to_owned(), value);
    }

    /// The value each recipe site on each axis gave this iteration.
    pub fn recipe_sweep_values(&self) -> BTreeMap<String, BTreeMap<String, u64>> {
        self.recipe_sweep_values.borrow().clone()
    }

    /// Record an outcome metric for this iteration (e.g. `bad_debt`,
    /// `liquidations`). Surfaced as risk-surface cell metric percentiles.
    pub fn record_metric(&mut self, name: &str, value: f64) {
        self.iteration_metrics.insert(name.to_owned(), value);
    }

    /// Add one to an outcome metric for this iteration, starting from 0.
    pub fn count_metric(&mut self, name: &str) {
        *self.iteration_metrics.entry(name.to_owned()).or_insert(0.0) += 1.0;
    }

    /// Record an error-severity invariant fire for this iteration. A non-empty
    /// set marks the iteration as a risk-surface `fail`. Deduplicated and kept
    /// sorted for deterministic serialization.
    pub fn record_invariant_fire(&mut self, name: &str) {
        if let Err(insert_at) = self
            .iteration_invariant_fires
            .binary_search_by(|n| n.as_str().cmp(name))
        {
            self.iteration_invariant_fires
                .insert(insert_at, name.to_owned());
        }
    }

    /// Record what a check after flow step `step` found for `invariant`. Only
    /// a change from its previous outcome is kept, so a breach followed by a
    /// recovery reads as two entries. A breach also fires the invariant for
    /// the iteration: a run that broke it once failed, whatever came after.
    pub fn record_invariant_step(&mut self, invariant: &str, step: u64, outcome: StepOutcome) {
        let previous = self
            .iteration_invariant_steps
            .iter()
            .rev()
            .find(|entry| entry.invariant == invariant)
            .map_or(StepOutcome::Held, |entry| entry.outcome);
        if outcome == StepOutcome::Breached {
            self.record_invariant_fire(invariant);
        }
        if let Err(at) = self
            .iteration_step_checked
            .binary_search_by(|name| name.as_str().cmp(invariant))
        {
            self.iteration_step_checked.insert(at, invariant.to_owned());
        }
        if outcome != previous {
            self.iteration_invariant_steps.push(InvariantStep {
                invariant: invariant.to_owned(),
                step,
                outcome,
                service: self.step_check_after.map(str::to_owned),
            });
        }
    }

    /// Which service the next step check follows; `None` for the flow itself.
    pub fn set_step_check_after(&mut self, service: Option<&'static str>) {
        self.step_check_after = service;
    }

    pub fn iteration_invariant_steps(&self) -> &[InvariantStep] {
        &self.iteration_invariant_steps
    }

    pub fn iteration_step_checked(&self) -> &[String] {
        &self.iteration_step_checked
    }

    /// Every parameter of this iteration, without recording a read: a sim
    /// reads a swept axis with `sweep_value`, which the `sweep_read` gate
    /// sees, so reading one axis never vouches for another.
    pub fn iteration_parameters(&self) -> &BTreeMap<String, f64> {
        &self.iteration_parameters
    }

    pub fn iteration_metrics(&self) -> &BTreeMap<String, f64> {
        &self.iteration_metrics
    }

    /// Count a persona action skipped before sending `instruction`.
    pub fn record_skip(&mut self, instruction: &str) {
        *self
            .iteration_skips
            .entry(instruction.to_owned())
            .or_insert(0) += 1;
    }

    pub fn record_skip_reason(&mut self, reason: SkipReason) {
        *self.iteration_skip_reasons.entry(reason).or_insert(0) += 1;
    }

    /// Note that `actor`, acting as `persona`, decided on a trigger comparing
    /// `key`, and whether `key` had a value then (an unavailable one, whose
    /// account does not exist, has none).
    pub fn record_trigger_observation(
        &mut self,
        actor: &str,
        persona: &str,
        key: &str,
        available: bool,
    ) {
        let seen = self
            .iteration_trigger_observations
            .entry((actor.to_owned(), persona.to_owned(), key.to_owned()))
            .or_insert(false);
        *seen |= available;
    }

    /// Each trigger key an actor decided on this iteration, and whether it
    /// ever had a value: a trigger on one that never did could not fire.
    pub fn iteration_trigger_observations(&self) -> Vec<TriggerObservation> {
        self.iteration_trigger_observations
            .iter()
            .map(|((actor, persona, key), observed)| TriggerObservation {
                actor: actor.clone(),
                persona: persona.clone(),
                key: key.clone(),
                observed: *observed,
            })
            .collect()
    }

    /// Each distinct skip reason this iteration, with its count, in a stable order.
    pub fn iteration_skip_reasons(&self) -> Vec<SkipCount> {
        self.iteration_skip_reasons
            .iter()
            .map(|(reason, count)| SkipCount {
                reason: reason.clone(),
                count: *count,
            })
            .collect()
    }

    pub fn iteration_skips(&self) -> &BTreeMap<String, u64> {
        &self.iteration_skips
    }

    /// Every program loaded from a `.so` so far, by program id.
    pub fn loaded_programs(&self) -> &BTreeMap<String, LoadedProgram> {
        &self.loaded_programs
    }

    /// Every account snapshot file loaded so far, by path.
    pub fn loaded_snapshots(&self) -> &BTreeMap<String, LoadedSnapshot> {
        &self.loaded_snapshots
    }

    pub(crate) fn record_snapshot(&mut self, path: &Path, sha256: String, fetched: bool) {
        let path = relative_to_cwd(path);
        self.loaded_snapshots.insert(
            path.clone(),
            LoadedSnapshot {
                path,
                sha256,
                fetched,
            },
        );
    }

    pub fn iteration_invariant_fires(&self) -> &[String] {
        &self.iteration_invariant_fires
    }

    pub(crate) fn clear_invariant_fires(&mut self) {
        self.iteration_invariant_fires.clear();
    }

    pub fn svm(&self) -> &LiteSVM {
        &self.svm
    }

    pub fn svm_mut(&mut self) -> &mut LiteSVM {
        &mut self.svm
    }

    pub fn program_id(&self) -> Pubkey {
        self.program_id
    }

    pub fn set_program_id(&mut self, program_id: Pubkey) {
        self.program_id = program_id;
    }

    pub fn admin_pubkey(&self) -> Pubkey {
        self.admin.pubkey()
    }

    pub fn admin_keypair(&self) -> &Keypair {
        &self.admin
    }

    pub fn rng(&mut self) -> &mut RiptideRng {
        &mut self.rng
    }

    /// Send every transaction until the next call as `actor` (`None`: as no
    /// one), and return who they were sent as before. The persona step sets
    /// it around each persona's action.
    pub fn act_as(&mut self, actor: Option<String>) -> Option<String> {
        std::mem::replace(&mut self.acting_as, actor)
    }

    /// Record, on every transaction outcome, which program-under-test
    /// instructions it sent. The generated crate registers its IDL's namer.
    pub fn name_instructions_with(&mut self, namer: InstructionNamer) {
        self.instruction_namer = Some(namer);
    }

    /// Name, on every failed transaction outcome, the program error that
    /// refused it. The generated crate registers its IDL's error namer.
    pub fn name_errors_with(&mut self, namer: ErrorNamer) {
        self.error_namer = Some(namer);
    }

    /// Whether outcomes name their instructions: a namer is registered.
    pub fn names_instructions(&self) -> bool {
        self.instruction_namer.is_some()
    }

    fn instruction_names(&self, ixs: &[Instruction]) -> Vec<String> {
        let Some(namer) = self.instruction_namer else {
            return Vec::new();
        };
        ixs.iter()
            .filter(|ix| ix.program_id == self.program_id)
            .filter_map(|ix| namer(&ix.data))
            .map(str::to_owned)
            .collect()
    }

    pub fn set_rng_seed(&mut self, seed: [u8; 32]) {
        self.rng = RiptideRng::from_seed(seed);
    }

    /// The seed this iteration runs from.
    pub fn seed(&self) -> [u8; 32] {
        self.rng.seed()
    }

    pub fn register_keypair(&mut self, keypair: Keypair) -> Pubkey {
        let pubkey = keypair.pubkey();
        self.signers.insert(pubkey, keypair);
        pubkey
    }

    pub fn register_keypair_ref(&mut self, keypair: &Keypair) -> Pubkey {
        self.register_keypair(keypair.insecure_clone())
    }

    pub fn keypair(&self, pubkey: &Pubkey) -> Option<&Keypair> {
        self.signers.get(pubkey)
    }

    pub fn airdrop(&mut self, pubkey: &Pubkey, lamports: u64) -> Result<()> {
        self.svm
            .airdrop(pubkey, lamports)
            .map(|_| ())
            .map_err(|failed| {
                let reason = failed
                    .meta
                    .logs
                    .iter()
                    .filter(|log| !log.starts_with("Program "))
                    .cloned()
                    .collect::<Vec<_>>();
                let reason = if reason.is_empty() {
                    failed.err.to_string()
                } else {
                    reason.join("; ")
                };
                anyhow!("airdrop of {lamports} lamports to {pubkey} failed: {reason}")
            })
    }

    pub fn load_program_from_so(&mut self, so_path: impl AsRef<Path>) -> Result<Pubkey> {
        let so_path = so_path.as_ref();
        let keypair_path = so_path.with_file_name(format!(
            "{}-keypair.json",
            so_path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .unwrap_or("program")
        ));
        let program_keypair = read_keypair_file(&keypair_path).map_err(|error| {
            anyhow!(
                "read program keypair {} for {}: {error}",
                keypair_path.display(),
                so_path.display()
            )
        })?;
        let program_id = program_keypair.pubkey();
        self.add_program_from_so(program_id, so_path)?;
        self.program_id = program_id;
        Ok(program_id)
    }

    pub fn load_primary_program_from_so(&mut self, so_path: impl AsRef<Path>) -> Result<Pubkey> {
        self.load_program_from_so(so_path)
    }

    pub fn add_program_from_so(
        &mut self,
        program_id: Pubkey,
        so_path: impl AsRef<Path>,
    ) -> Result<Pubkey> {
        let so_path = so_path.as_ref();
        let program_bytes = std::fs::read(so_path)
            .with_context(|| format!("read program artifact {}", so_path.display()))?;
        self.svm
            .add_program(program_id, &program_bytes)
            .map_err(|error| {
                anyhow!(
                    "load program {} as {program_id}: {error}",
                    so_path.display()
                )
            })?;
        self.loaded_programs.insert(
            program_id.to_string(),
            LoadedProgram {
                path: relative_to_cwd(so_path),
                sha256: format!("{:x}", Sha256::digest(&program_bytes)),
            },
        );
        Ok(program_id)
    }

    pub fn load_dependency_program_from_so(
        &mut self,
        program_id: Pubkey,
        so_path: impl AsRef<Path>,
    ) -> Result<Pubkey> {
        self.add_program_from_so(program_id, so_path)
    }

    pub fn transaction(&mut self) -> WorldTransactionBuilder<'_> {
        WorldTransactionBuilder::new(self)
    }

    pub fn process_transaction(
        &mut self,
        ixs: &[Instruction],
        label: Option<&str>,
    ) -> Result<TxOutcome> {
        self.process_transaction_expect_success(ixs, label)
    }

    pub fn process_transaction_expect_success(
        &mut self,
        ixs: &[Instruction],
        label: Option<&str>,
    ) -> Result<TxOutcome> {
        let outcome = self.process_transaction_outcome(ixs, label)?;
        enforce_expected_success(outcome, label)
    }

    pub fn process_transaction_expect_error(
        &mut self,
        ixs: &[Instruction],
        label: Option<&str>,
    ) -> Result<TxOutcome> {
        let outcome = self.process_transaction_outcome(ixs, label)?;
        self.enforce_expected_error(outcome, label)
    }

    pub fn process_transaction_outcome(
        &mut self,
        ixs: &[Instruction],
        label: Option<&str>,
    ) -> Result<TxOutcome> {
        let signer_pubkeys = self.legacy_transaction_signers(ixs);
        self.send_transaction_with_signers(ixs, label, &signer_pubkeys)
    }

    fn process_transaction_outcome_with_selected_signers(
        &mut self,
        ixs: &[Instruction],
        label: Option<&str>,
        selected_signers: &[Pubkey],
    ) -> Result<TxOutcome> {
        let signer_pubkeys = self.resolve_transaction_signers(ixs, label, selected_signers)?;
        self.send_transaction_with_signers(ixs, label, &signer_pubkeys)
    }

    /// Exactly `given` sign, with `fee_payer` (admin by default) paying: every
    /// signer an instruction requires must be among them, and each one given
    /// must be required or be the fee payer. No seat is filled from the
    /// registered keypairs, so a setup that forgot to say who signs fails here
    /// rather than signing as whoever happens to be registered.
    fn exact_transaction_signers(
        &self,
        ixs: &[Instruction],
        label: Option<&str>,
        given: &[Pubkey],
        fee_payer: Option<Pubkey>,
    ) -> Result<Vec<Pubkey>> {
        let label = label.unwrap_or("unlabelled");
        let payer = fee_payer.unwrap_or_else(|| self.admin.pubkey());
        let required = required_instruction_signers(ixs);
        for pubkey in &required {
            if *pubkey != payer && !given.contains(pubkey) {
                bail!(
                    "transaction `{label}` needs {pubkey} to sign an instruction, but it is not among the signers given; \
                     exact signing fills no seat from the registered keypairs"
                );
            }
        }
        let mut signers = vec![payer];
        for pubkey in given {
            if *pubkey != payer && !required.contains(pubkey) {
                bail!(
                    "transaction `{label}` was given signer {pubkey}, but no instruction requires that signer"
                );
            }
            push_unique_pubkey(&mut signers, *pubkey);
        }
        for pubkey in &signers {
            if !self.signers.contains_key(pubkey) {
                bail!(
                    "transaction `{label}` is signed by {pubkey}, but World has no registered keypair"
                );
            }
        }
        Ok(signers)
    }

    /// Sends with `signer_pubkeys`, the first of which pays the fee.
    fn send_transaction_with_signers(
        &mut self,
        ixs: &[Instruction],
        label: Option<&str>,
        signer_pubkeys: &[Pubkey],
    ) -> Result<TxOutcome> {
        let instructions = self.instruction_names(ixs);
        let actor = self.acting_as.clone();
        let blockhash = self.svm.latest_blockhash();
        let signers = signer_pubkeys
            .iter()
            .map(|pubkey| {
                self.signers.get(pubkey).ok_or_else(|| {
                    anyhow!(
                        "transaction requires signer {pubkey}, but World has no registered keypair"
                    )
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let payer = signer_pubkeys
            .first()
            .copied()
            .unwrap_or_else(|| self.admin.pubkey());
        let mut tx = Transaction::new_signed_with_payer(ixs, Some(&payer), &signers, blockhash);
        // A transaction identical to one already sent (a flow depositing the
        // same amount twice) would be refused as `AlreadyProcessed`; on a chain
        // the later send carries a later blockhash, so it does here too.
        while self.svm.get_transaction(&tx.signatures[0]).is_some() {
            self.svm.expire_blockhash();
            tx = Transaction::new_signed_with_payer(
                ixs,
                Some(&payer),
                &signers,
                self.svm.latest_blockhash(),
            );
        }
        let outcome = match self.svm.send_transaction(tx) {
            Ok(meta) => TxOutcome {
                label: label.map(str::to_owned),
                ok: true,
                expected_error: false,
                signature: meta.signature.to_string(),
                error: None,
                logs: meta.logs,
                compute_units_consumed: meta.compute_units_consumed,
                instructions,
                actor,
                error_name: None,
                refusal: None,
            },
            Err(failed) => TxOutcome {
                label: label.map(str::to_owned),
                ok: false,
                expected_error: false,
                signature: failed.meta.signature.to_string(),
                error: Some(format!("{:?}", failed.err)),
                error_name: name_custom_error(
                    &failed.meta.logs,
                    &self.program_id,
                    self.error_namer,
                ),
                refusal: Some(crate::tx_error::classify_refusal(
                    &failed.meta.logs,
                    &self.program_id,
                )),
                logs: failed.meta.logs,
                compute_units_consumed: failed.meta.compute_units_consumed,
                instructions,
                actor,
            },
        };
        self.tx_log.push(outcome.clone());
        Ok(outcome)
    }

    fn legacy_transaction_signers(&self, ixs: &[Instruction]) -> Vec<Pubkey> {
        let mut signer_pubkeys = vec![self.admin.pubkey()];
        for ix in ixs {
            for account in &ix.accounts {
                if account.is_signer
                    && self.signers.contains_key(&account.pubkey)
                    && !signer_pubkeys.contains(&account.pubkey)
                {
                    signer_pubkeys.push(account.pubkey);
                }
            }
        }
        signer_pubkeys
    }

    fn resolve_transaction_signers(
        &self,
        ixs: &[Instruction],
        label: Option<&str>,
        selected_signers: &[Pubkey],
    ) -> Result<Vec<Pubkey>> {
        let label = label.unwrap_or("unlabelled");
        let admin = self.admin.pubkey();
        let required_signers = required_instruction_signers(ixs);
        let mut signer_pubkeys = vec![admin];

        for pubkey in selected_signers {
            if !self.signers.contains_key(pubkey) {
                bail!(
                    "transaction `{label}` requested signer {pubkey}, but World has no registered keypair"
                );
            }
            if *pubkey != admin && !required_signers.contains(pubkey) {
                bail!(
                    "transaction `{label}` requested signer {pubkey}, but no instruction requires that signer"
                );
            }
            push_unique_pubkey(&mut signer_pubkeys, *pubkey);
        }

        for pubkey in required_signers {
            if pubkey == admin {
                continue;
            }
            if !self.signers.contains_key(&pubkey) {
                bail!(
                    "transaction `{label}` requires signer {pubkey}, but World has no registered keypair"
                );
            }
            push_unique_pubkey(&mut signer_pubkeys, pubkey);
        }

        Ok(signer_pubkeys)
    }

    fn enforce_expected_error(
        &mut self,
        mut outcome: TxOutcome,
        label: Option<&str>,
    ) -> Result<TxOutcome> {
        if outcome.ok {
            Err(anyhow!(
                "transaction `{}` succeeded, but the simulation expected an error",
                label.unwrap_or("unlabelled")
            ))
        } else {
            outcome.expected_error = true;
            if let Some(last) = self.tx_log.last_mut() {
                if last.signature == outcome.signature {
                    last.expected_error = true;
                }
            }
            Ok(outcome)
        }
    }

    pub fn tx_log(&self) -> &[TxOutcome] {
        &self.tx_log
    }

    pub fn clear_tx_log(&mut self) {
        self.tx_log.clear();
    }

    pub fn get_account(&self, pubkey: &Pubkey) -> Option<Account> {
        self.svm.get_account(pubkey)
    }

    /// The little-endian unsigned integer of `width` bytes (1 to 16) at
    /// `offset` of the account's data; `None` when the account is missing, its
    /// data ends before the field, or the width is out of range.
    pub fn read_uint(&self, pubkey: &Pubkey, offset: usize, width: usize) -> Option<u128> {
        if !(1..=16).contains(&width) {
            return None;
        }
        let account = self.get_account(pubkey)?;
        let bytes = account.data.get(offset..offset.checked_add(width)?)?;
        let mut buf = [0u8; 16];
        buf[..width].copy_from_slice(bytes);
        Some(u128::from_le_bytes(buf))
    }

    /// The little-endian two's-complement integer of `width` bytes (1 to 16)
    /// at `offset`, sign-extended; `None` as for [`World::read_uint`].
    pub fn read_int(&self, pubkey: &Pubkey, offset: usize, width: usize) -> Option<i128> {
        let shift = 128 - 8 * width as u32;
        self.read_uint(pubkey, offset, width)
            .map(|value| ((value << shift) as i128) >> shift)
    }

    pub fn set_account(&mut self, pubkey: Pubkey, account: Account) -> Result<()> {
        self.svm
            .set_account(pubkey, account)
            .map_err(|error| anyhow!("set account {pubkey}: {error}"))
    }

    pub fn mutate_account(
        &mut self,
        pubkey: &Pubkey,
        mutate: impl FnOnce(&mut Account),
    ) -> Result<()> {
        let mut account = self
            .get_account(pubkey)
            .ok_or_else(|| anyhow!("account {pubkey} is missing"))?;
        mutate(&mut account);
        self.set_account(*pubkey, account)
    }

    pub fn load_account_from_json_file(
        &mut self,
        pubkey: Pubkey,
        path: impl AsRef<Path>,
    ) -> Result<Pubkey> {
        let (account, sha256) =
            crate::bootstrap::read_account_snapshot_hashed(path.as_ref(), &pubkey)?;
        self.set_account(pubkey, account)?;
        self.record_snapshot(path.as_ref(), sha256, false);
        Ok(pubkey)
    }

    pub fn fork_account_to_json_cache(
        &mut self,
        pubkey: Pubkey,
        cluster: &str,
        cache_path: impl AsRef<Path>,
        overwrite: bool,
    ) -> Result<Pubkey> {
        let account =
            crate::bootstrap::load_or_fetch_account(&pubkey, cluster, cache_path, overwrite)?;
        self.set_account(pubkey, account)?;
        Ok(pubkey)
    }

    pub fn apply_manifest(&mut self, manifest_path: impl AsRef<Path>) -> Result<BootstrapReport> {
        crate::bootstrap::apply_manifest(self, manifest_path)
    }

    pub fn apply_manifest_if_exists(
        &mut self,
        manifest_path: impl AsRef<Path>,
    ) -> Result<Option<BootstrapReport>> {
        crate::bootstrap::apply_manifest_if_exists(self, manifest_path)
    }

    pub fn get_account_with_borsh<T: BorshDeserialize>(&self, pubkey: &Pubkey) -> Result<T> {
        let account = self
            .get_account(pubkey)
            .ok_or_else(|| anyhow!("account {pubkey} is missing"))?;
        T::try_from_slice(&account.data).map_err(Into::into)
    }

    pub fn set_account_data_with_borsh<T: BorshSerialize>(
        &mut self,
        pubkey: &Pubkey,
        value: &T,
    ) -> Result<()> {
        let data = to_vec(value)?;
        self.mutate_account(pubkey, |account| {
            account.data = data;
        })
    }

    pub fn set_account_with_borsh<T: BorshSerialize>(
        &mut self,
        pubkey: Pubkey,
        owner: Pubkey,
        lamports: u64,
        value: &T,
    ) -> Result<Pubkey> {
        self.set_account(
            pubkey,
            Account {
                lamports,
                data: to_vec(value)?,
                owner,
                ..Default::default()
            },
        )?;
        Ok(pubkey)
    }

    pub fn get_sysvar<T>(&self) -> T
    where
        T: solana_sysvar::Sysvar + solana_sysvar_id::SysvarId + wincode::DeserializeOwned<Dst = T>,
    {
        self.svm.get_sysvar::<T>()
    }

    pub fn set_sysvar<T>(&mut self, sysvar: &T)
    where
        T: solana_sysvar::Sysvar + solana_sysvar_id::SysvarId + wincode::Serialize<Src = T>,
    {
        self.svm.set_sysvar(sysvar);
        self.svm.expire_blockhash();
    }

    pub fn clock(&self) -> Clock {
        self.get_sysvar::<Clock>()
    }

    pub fn set_clock(&mut self, clock: Clock) {
        self.set_sysvar(&clock);
    }

    pub fn warp_to_slot(&mut self, slot: u64) {
        self.svm.warp_to_slot(slot);
        let mut clock = self.clock();
        clock.slot = slot;
        self.svm.set_sysvar(&clock);
        self.svm.expire_blockhash();
    }

    pub fn warp_to_epoch(&mut self, epoch: u64) {
        let mut clock = self.clock();
        clock.epoch = epoch;
        self.set_clock(clock);
    }

    pub fn warp_to_timestamp(&mut self, unix_timestamp: i64) {
        let mut clock = self.clock();
        clock.unix_timestamp = unix_timestamp;
        self.set_clock(clock);
    }

    /// Advance to a fresh blockhash so otherwise-identical transactions — e.g. a
    /// persona repeating the same fixed-size action across flows — don't dedup to
    /// `AlreadyProcessed` in LiteSVM. Deterministic (no wall clock).
    pub fn expire_blockhash(&mut self) {
        self.svm.expire_blockhash();
    }

    pub fn advance_slots(&mut self, slots: u64) {
        let current = self.clock().slot;
        self.warp_to_slot(current.saturating_add(slots));
    }

    pub fn advance_time(&mut self, seconds: i64) {
        let current = self.clock().unix_timestamp;
        self.warp_to_timestamp(current.saturating_add(seconds));
    }

    pub fn advance_clock(&mut self, slots: u64, seconds: i64) {
        let mut clock = self.clock();
        clock.slot = clock.slot.saturating_add(slots);
        clock.unix_timestamp = clock.unix_timestamp.saturating_add(seconds);
        self.svm.warp_to_slot(clock.slot);
        self.set_clock(clock);
    }

    pub fn spl_mint(
        &mut self,
        pubkey: Pubkey,
        mint_authority: Pubkey,
        supply: u64,
        decimals: u8,
    ) -> Result<Pubkey> {
        self.set_account(
            pubkey,
            Account {
                lamports: self.svm.minimum_balance_for_rent_exemption(82),
                data: spl_mint_data(mint_authority, supply, decimals),
                owner: token_program_id(),
                ..Default::default()
            },
        )?;
        Ok(pubkey)
    }

    /// Allocates `space` zeroed, rent-exempt bytes at `pubkey`, owned by
    /// `owner`, for that program's initializer to fill: the account a client
    /// creates before calling a native program. An existing account is refused,
    /// since allocating over it would drop what it holds.
    pub fn program_account(
        &mut self,
        pubkey: Pubkey,
        owner: Pubkey,
        space: usize,
    ) -> Result<Pubkey> {
        if let Some(account) = self.get_account(&pubkey) {
            if account.lamports > 0 || !account.data.is_empty() {
                bail!(
                    "{pubkey} already holds {} bytes owned by {}: allocating it for {owner} would drop them. Use an unused address",
                    account.data.len(),
                    account.owner
                );
            }
        }
        self.set_account(
            pubkey,
            Account {
                lamports: self.svm.minimum_balance_for_rent_exemption(space),
                data: vec![0; space],
                owner,
                ..Default::default()
            },
        )?;
        Ok(pubkey)
    }

    pub fn spl_token_2022_mint(
        &mut self,
        pubkey: Pubkey,
        mint_authority: Pubkey,
        supply: u64,
        decimals: u8,
    ) -> Result<Pubkey> {
        self.set_account(
            pubkey,
            Account {
                lamports: self.svm.minimum_balance_for_rent_exemption(82),
                data: spl_token_2022_mint_data(mint_authority, supply, decimals),
                owner: token_2022_program_id(),
                ..Default::default()
            },
        )?;
        Ok(pubkey)
    }

    /// Creates or overwrites an SPL Token account of `mint` holding `amount`, and
    /// moves the mint's supply by the change in this account's balance, so the
    /// tokens it holds are tokens the mint issued. Create the mint first. An
    /// existing token account of another mint is refused: its tokens would
    /// vanish while that mint's supply still counted them.
    pub fn spl_token_account(
        &mut self,
        pubkey: Pubkey,
        mint: Pubkey,
        authority: Pubkey,
        amount: u64,
    ) -> Result<Pubkey> {
        if pubkey == mint {
            bail!("{pubkey} is the mint itself: a token account of it needs its own address");
        }
        let occupied = self
            .get_account(&pubkey)
            .filter(|account| !account.data.is_empty());
        if let Some(account) = &occupied {
            if account.owner != token_program_id() || account.data.len() != SPL_TOKEN_ACCOUNT_LEN {
                bail!(
                    "{pubkey} already holds {} bytes owned by {}, not an SPL Token account: funding it would overwrite them. Use an unused address",
                    account.data.len(),
                    account.owner
                );
            }
        }
        let existing = occupied;
        if let Some(account) = &existing {
            let held_mint = Pubkey::try_from(&account.data[0..32]).expect("32 bytes");
            if held_mint != mint {
                bail!(
                    "{pubkey} is already a token account of mint {held_mint}: funding it as a token account of {mint} would drop tokens {held_mint} still counts in its supply. Use another address"
                );
            }
        }
        let previous = existing
            .map(|account| u64::from_le_bytes(account.data[64..72].try_into().expect("8 bytes")))
            .unwrap_or(0);
        let mut mint_account = self
            .get_account(&mint)
            .filter(|account| {
                account.owner == token_program_id()
                    && account.data.len() == SPL_MINT_LEN
                    && account.data[45] == 1
            })
            .ok_or_else(|| {
                anyhow!(
                    "mint {mint} is not an initialized SPL Token mint: create it with `spl_mint` before funding a token account of it"
                )
            })?;
        let supply = u64::from_le_bytes(mint_account.data[36..44].try_into().expect("8 bytes"));
        let supply = supply
            .checked_sub(previous)
            .and_then(|rest| rest.checked_add(amount))
            .ok_or_else(|| {
                anyhow!(
                    "funding token account {pubkey} with {amount} overflows mint {mint}'s supply"
                )
            })?;
        mint_account.data[36..44].copy_from_slice(&supply.to_le_bytes());
        self.set_account(mint, mint_account)?;
        self.set_account(
            pubkey,
            Account {
                lamports: self.svm.minimum_balance_for_rent_exemption(165),
                data: spl_token_account_data(mint, authority, amount),
                owner: token_program_id(),
                ..Default::default()
            },
        )?;
        Ok(pubkey)
    }

    /// Creates `owner`'s SPL Token associated token account for `mint`, holding `amount`, at the
    /// address the ATA program derives, and returns that address.
    pub fn spl_associated_token_account(
        &mut self,
        owner: Pubkey,
        mint: Pubkey,
        amount: u64,
    ) -> Result<Pubkey> {
        let address = associated_token_address(&owner, &mint, &token_program_id());
        self.spl_token_account(address, mint, owner, amount)
    }

    pub fn add_service(&mut self, service: impl Service + 'static) {
        self.services.push(Box::new(service));
    }

    pub fn tick_services(&mut self) {
        for ordinal in 0..self.services.len() {
            self.tick_service(ordinal);
        }
    }

    pub fn service_count(&self) -> usize {
        self.services.len()
    }

    /// Run one service, by the order it was added in, and return its name.
    pub fn tick_service(&mut self, ordinal: usize) -> &'static str {
        let mut services = std::mem::take(&mut self.services);
        let service = &mut services[ordinal];
        service.tick(self);
        let name = service.name();
        self.service_tick_count = self.service_tick_count.saturating_add(1);
        self.services = services;
        name
    }

    pub fn service_tick_count(&self) -> u64 {
        self.service_tick_count
    }

    pub fn configure_guided_artifacts(
        &mut self,
        metrics: MetricsConfig,
        regression: RegressionConfig,
    ) {
        self.metrics_config = metrics;
        self.regression_config = regression;
    }

    pub fn metrics_config(&self) -> &MetricsConfig {
        &self.metrics_config
    }

    pub fn regression_config(&self) -> &RegressionConfig {
        &self.regression_config
    }

    pub fn account_state_hash(&self, pubkey: &Pubkey) -> Result<String> {
        let account = self
            .get_account(pubkey)
            .ok_or_else(|| anyhow!("account {pubkey} is missing for regression hashing"))?;
        Ok(account_state_hash(pubkey, &account))
    }
}

impl<'world> WorldTransactionBuilder<'world> {
    fn new(world: &'world mut World) -> Self {
        Self {
            world,
            instructions: Vec::new(),
            label: None,
            actor: None,
            signer_pubkeys: Vec::new(),
            expectation: TxExpectation::Success,
            exact_signers: false,
            fee_payer: None,
        }
    }

    /// Sign with exactly the signers given (and the fee payer): a signer an
    /// instruction requires but that was not given is an error, even when the
    /// World holds its keypair.
    pub fn exact_signers(mut self) -> Self {
        self.exact_signers = true;
        self
    }

    /// Who pays the transaction fee; admin by default. Needs [`Self::exact_signers`].
    pub fn fee_payer(mut self, pubkey: Pubkey) -> Self {
        self.fee_payer = Some(pubkey);
        self
    }

    pub fn instruction(mut self, instruction: Instruction) -> Self {
        self.instructions.push(instruction);
        self
    }

    /// Who this transaction is sent as (`"maker"`, `"keeper"`): what an
    /// Assessment's Coverage names as an exercised actor.
    pub fn actor(mut self, actor: impl Into<String>) -> Self {
        self.actor = Some(actor.into());
        self
    }

    pub fn instructions(mut self, instructions: impl IntoIterator<Item = Instruction>) -> Self {
        self.instructions.extend(instructions);
        self
    }

    pub fn label(mut self, label: impl Into<String>) -> Self {
        self.label = Some(label.into());
        self
    }

    pub fn signer(mut self, pubkey: Pubkey) -> Self {
        push_unique_pubkey(&mut self.signer_pubkeys, pubkey);
        self
    }

    pub fn signers(mut self, pubkeys: impl IntoIterator<Item = Pubkey>) -> Self {
        for pubkey in pubkeys {
            push_unique_pubkey(&mut self.signer_pubkeys, pubkey);
        }
        self
    }

    pub fn expect_success(mut self) -> Self {
        self.expectation = TxExpectation::Success;
        self
    }

    pub fn expect_error(mut self) -> Self {
        self.expectation = TxExpectation::Error;
        self
    }

    pub fn record_outcome(mut self) -> Self {
        self.expectation = TxExpectation::Outcome;
        self
    }

    pub fn send(self) -> Result<TxOutcome> {
        let Self {
            world,
            instructions,
            label,
            actor,
            signer_pubkeys,
            expectation,
            exact_signers,
            fee_payer,
        } = self;
        if fee_payer.is_some() && !exact_signers {
            bail!(
                "transaction `{}` names a fee payer without exact_signers()",
                label.as_deref().unwrap_or("unlabelled")
            );
        }
        let ambient = actor.map(|actor| world.act_as(Some(actor)));
        let outcome = if exact_signers {
            world
                .exact_transaction_signers(
                    &instructions,
                    label.as_deref(),
                    &signer_pubkeys,
                    fee_payer,
                )
                .and_then(|signers| {
                    world.send_transaction_with_signers(&instructions, label.as_deref(), &signers)
                })
        } else {
            world.process_transaction_outcome_with_selected_signers(
                &instructions,
                label.as_deref(),
                &signer_pubkeys,
            )
        };
        if let Some(ambient) = ambient {
            world.act_as(ambient);
        }
        let outcome = outcome?;
        match expectation {
            TxExpectation::Outcome => Ok(outcome),
            TxExpectation::Success => enforce_expected_success(outcome, label.as_deref()),
            TxExpectation::Error => world.enforce_expected_error(outcome, label.as_deref()),
        }
    }
}

fn enforce_expected_success(outcome: TxOutcome, label: Option<&str>) -> Result<TxOutcome> {
    if outcome.ok {
        Ok(outcome)
    } else {
        let error = outcome.error.as_deref().unwrap_or("unknown error");
        // The program's own name for the error leads: `InsufficientFunds`
        // says what to fix, `Custom(1)` does not.
        let reason = match outcome.error_name.as_deref() {
            Some(name) => format!("{name} ({error})"),
            None => error.to_owned(),
        };
        Err(anyhow!(
            "transaction `{}` failed: {reason}",
            label.unwrap_or("unlabelled")
        ))
    }
}

fn required_instruction_signers(ixs: &[Instruction]) -> Vec<Pubkey> {
    let mut required = Vec::new();
    for ix in ixs {
        for account in &ix.accounts {
            if account.is_signer {
                push_unique_pubkey(&mut required, account.pubkey);
            }
        }
    }
    required
}

fn push_unique_pubkey(pubkeys: &mut Vec<Pubkey>, pubkey: Pubkey) {
    if !pubkeys.contains(&pubkey) {
        pubkeys.push(pubkey);
    }
}

fn account_state_hash(pubkey: &Pubkey, account: &Account) -> String {
    let mut hasher = Sha256::new();
    hasher.update(pubkey.as_ref());
    hasher.update(account.lamports.to_le_bytes());
    hasher.update(account.owner.as_ref());
    hasher.update([u8::from(account.executable)]);
    hasher.update(account.rent_epoch.to_le_bytes());
    hasher.update(&account.data);
    format!("{:x}", hasher.finalize())
}

/// Lamports the world can airdrop in all: a billion SOL, so a stress test can
/// fund whales in SOL-denominated protocols.
const AIRDROP_SUPPLY_LAMPORTS: u64 = 1_000_000_000 * 1_000_000_000;

fn deterministic_admin_keypair() -> Keypair {
    Keypair::new_from_array([0xAD; 32])
}

impl Default for World {
    fn default() -> Self {
        Self::new(Pubkey::default())
    }
}

/// The byte lengths of an SPL Token mint and token account.
const SPL_MINT_LEN: usize = 82;
const SPL_TOKEN_ACCOUNT_LEN: usize = 165;

/// `path` relative to the working directory (the sim crate, under `cargo run`),
/// with `/` separators, so a run records it the same on every machine; the
/// path as given when there is no common ancestor.
fn relative_to_cwd(path: &Path) -> String {
    // Lexical, never canonical: a symlinked `.so`, cache directory or crate
    // is recorded as the path a rerun opens, not where it pointed this time.
    // A relative path is kept as given, so it resolves from the crate's real
    // directory exactly as the kernel resolved it from this working directory.
    if path.is_relative() {
        let given = path.to_string_lossy().replace('\\', "/");
        return given.strip_prefix("./").map(str::to_owned).unwrap_or(given);
    }
    let given = path.to_string_lossy().replace('\\', "/");
    let Ok(cwd) = std::env::current_dir() else {
        return given;
    };
    let base: Vec<_> = cwd.components().collect();
    let parts: Vec<_> = path.components().collect();
    let common = base
        .iter()
        .zip(&parts)
        .take_while(|(left, right)| left == right)
        .count();
    let mut segments: Vec<String> = vec!["..".to_owned(); base.len() - common];
    segments.extend(
        parts[common..]
            .iter()
            .map(|part| part.as_os_str().to_string_lossy().into_owned()),
    );
    if segments.is_empty() {
        ".".to_owned()
    } else {
        segments.join("/")
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_world_records_every_sweep_axis_it_is_asked_for() {
        let mut world = World::default();
        world.record_parameter("taker_funding_pct", 150.0);
        assert!(world.sweep_axes_read().is_empty());
        assert_eq!(world.sweep_value("taker_funding_pct"), Some(150.0));
        assert_eq!(world.sweep_value("misspelt"), None);
        assert_eq!(world.sweep_axes_read(), ["misspelt", "taker_funding_pct"]);

        let mut world = World::default();
        world.record_parameter("shock", 1.0);
        world.record_parameter("liquidity", 2.0);
        assert_eq!(world.iteration_parameters()["shock"], 1.0);
        assert!(
            world.sweep_axes_read().is_empty(),
            "reading the map vouches for no axis, so an unread one is still caught"
        );
    }

    #[test]
    fn a_required_transaction_that_fails_names_the_program_error_first() {
        let named = super::TxOutcome {
            error: Some("InstructionError(0, Custom(1))".to_owned()),
            error_name: Some("TokenError::InsufficientFunds".to_owned()),
            ..Default::default()
        };
        let err =
            super::enforce_expected_success(named, Some("genesis make_offer[ana]")).unwrap_err();
        assert_eq!(
            err.to_string(),
            "transaction `genesis make_offer[ana]` failed: TokenError::InsufficientFunds (InstructionError(0, Custom(1)))"
        );
        let unnamed = super::TxOutcome {
            error: Some("InstructionError(0, Custom(9))".to_owned()),
            ..Default::default()
        };
        let err = super::enforce_expected_success(unnamed, Some("deposit")).unwrap_err();
        assert_eq!(
            err.to_string(),
            "transaction `deposit` failed: InstructionError(0, Custom(9))"
        );
    }

    #[test]
    fn a_program_account_is_zeroed_rent_exempt_and_never_allocated_twice() {
        use super::*;
        let mut world = World::default();
        let key = Pubkey::new_unique();
        let program = Pubkey::new_unique();
        world.program_account(key, program, 49).unwrap();
        let account = world.get_account(&key).unwrap();
        assert_eq!(account.owner, program);
        assert_eq!(account.data, vec![0u8; 49]);
        assert_eq!(
            account.lamports,
            world.svm.minimum_balance_for_rent_exemption(49)
        );
        let err = world.program_account(key, program, 49).unwrap_err();
        assert!(err.to_string().contains("already holds 49 bytes"), "{err}");
    }

    #[test]
    fn a_token_account_is_not_a_mint_and_keeps_its_mint() {
        let mut world = World::default();
        let authority = Pubkey::new_unique();
        let mint_a = world
            .spl_mint(Pubkey::new_unique(), authority, 0, 6)
            .unwrap();
        let mint_b = world
            .spl_mint(Pubkey::new_unique(), authority, 0, 6)
            .unwrap();
        let account = world
            .spl_token_account(Pubkey::new_unique(), mint_a, authority, 100)
            .unwrap();

        let error = world
            .spl_token_account(account, mint_b, authority, 50)
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("already a token account of mint"),
            "{error}"
        );

        let error = world
            .spl_token_account(Pubkey::new_unique(), account, authority, 1)
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("not an initialized SPL Token mint"),
            "a 165-byte token account is not a mint: {error}"
        );
        assert_eq!(
            world.get_account(&account).unwrap().data[64..72],
            100u64.to_le_bytes(),
            "the refused calls left the account as it was"
        );

        for destination in [mint_a, mint_b] {
            let error = world
                .spl_token_account(destination, mint_a, authority, 100)
                .unwrap_err();
            assert!(
                error.to_string().contains("mint itself")
                    || error.to_string().contains("not an SPL Token account"),
                "{error}"
            );
            assert_eq!(
                world.get_account(&destination).unwrap().data.len(),
                SPL_MINT_LEN,
                "a mint is never overwritten as a token account"
            );
        }
    }

    #[test]
    fn funding_a_token_account_issues_its_tokens_from_the_mint() {
        let mut world = World::default();
        let authority = Pubkey::new_unique();
        let mint = world
            .spl_mint(Pubkey::new_unique(), authority, 500, 6)
            .unwrap();
        let supply = |world: &World| {
            u64::from_le_bytes(
                world.get_account(&mint).unwrap().data[36..44]
                    .try_into()
                    .unwrap(),
            )
        };

        let ata = world
            .spl_associated_token_account(Pubkey::new_unique(), mint, 1_000)
            .unwrap();
        assert_eq!(supply(&world), 1_500);

        world.spl_token_account(ata, mint, authority, 400).unwrap();
        assert_eq!(
            supply(&world),
            900,
            "overwriting moves supply by the change"
        );

        let error = world
            .spl_associated_token_account(Pubkey::new_unique(), Pubkey::new_unique(), 1)
            .unwrap_err();
        assert!(
            error.to_string().contains("create it with `spl_mint`"),
            "{error}"
        );
    }

    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_symlinked_program_is_recorded_as_the_link_not_its_target() {
        let dir = std::env::temp_dir().join(format!("riptide-link-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let so = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../fixtures/programs/sbpf_v3_noop.so"
        );
        let link = dir.join("current.so");
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(so, &link).expect("symlink");
        let mut world = World::default();
        let program_id = Pubkey::new_unique();
        world.add_program_from_so(program_id, &link).expect("loads");
        let path = world.loaded_programs()[&program_id.to_string()]
            .path
            .clone();
        assert!(path.ends_with("/current.so"), "{path}");

        // A symlinked directory is kept too: repointing it changes what a rerun loads.
        let real = dir.join("real");
        std::fs::create_dir_all(&real).expect("real dir");
        std::fs::copy(so, real.join("pool.so")).expect("copy");
        let linked = dir.join("deploy");
        let _ = std::fs::remove_file(&linked);
        std::os::unix::fs::symlink(&real, &linked).expect("dir symlink");
        let other = Pubkey::new_unique();
        world
            .add_program_from_so(other, linked.join("pool.so"))
            .expect("loads");
        let path = world.loaded_programs()[&other.to_string()].path.clone();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(path.ends_with("/deploy/pool.so"), "{path}");
    }

    #[test]
    fn a_loaded_program_is_recorded_with_its_bytes_hash_and_a_portable_path() {
        let so = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../fixtures/programs/sbpf_v3_noop.so"
        );
        let bytes = std::fs::read(so).expect("fixture program");
        let mut world = World::default();
        let program_id = Pubkey::new_unique();
        world.add_program_from_so(program_id, so).expect("loads");
        let program = &world.loaded_programs()[&program_id.to_string()];
        assert_eq!(program.sha256, format!("{:x}", Sha256::digest(&bytes)));
        assert!(!program.path.starts_with('/'), "{}", program.path);
        assert!(
            program.path.ends_with("fixtures/programs/sbpf_v3_noop.so"),
            "{}",
            program.path
        );
    }
    use borsh::{BorshDeserialize, BorshSerialize};
    use solana_system_interface::instruction::transfer;

    #[test]
    fn an_outcome_names_the_program_instructions_it_sent_whatever_its_label() {
        let program = Pubkey::new_unique();
        let mut world = World::new(program);
        world.name_instructions_with(|data| data.starts_with(&[7, 7]).then_some("deposit"));
        let admin = world.admin_pubkey();
        let deposit = Instruction::new_with_bytes(program, &[7, 7, 1], Vec::new());
        let unknown = Instruction::new_with_bytes(program, &[9, 9], Vec::new());
        let elsewhere = transfer(&admin, &Pubkey::new_unique(), 1);

        let outcome = world
            .transaction()
            .instruction(elsewhere)
            .instruction(deposit)
            .instruction(unknown)
            .label("crowd_contribute")
            .record_outcome()
            .send()
            .unwrap();

        assert_eq!(outcome.instructions, vec!["deposit".to_string()]);
    }

    #[test]
    fn an_outcome_records_who_it_was_sent_as() {
        let mut world = World::default();
        let admin = world.admin_pubkey();
        let send = |world: &mut World, actor: Option<&str>| {
            let builder = world
                .transaction()
                .instruction(transfer(&admin, &Pubkey::new_unique(), 1_000_000))
                .record_outcome();
            match actor {
                Some(actor) => builder.actor(actor).send(),
                None => builder.send(),
            }
            .unwrap()
            .actor
        };

        assert_eq!(send(&mut world, None), None);
        assert_eq!(send(&mut world, Some("maker")).as_deref(), Some("maker"));
        world.act_as(Some("backer_a".into()));
        assert_eq!(send(&mut world, None).as_deref(), Some("backer_a"));
        assert_eq!(send(&mut world, Some("maker")).as_deref(), Some("maker"));
        assert_eq!(
            send(&mut world, None).as_deref(),
            Some("backer_a"),
            "an explicit actor is restored after"
        );
    }

    fn world_with_data(data: Vec<u8>) -> (World, Pubkey) {
        let mut world = World::default();
        let address = Pubkey::new_unique();
        world
            .set_account(
                address,
                Account {
                    lamports: 1_000_000,
                    data,
                    owner: Pubkey::new_unique(),
                    executable: false,
                    rent_epoch: 0,
                },
            )
            .unwrap();
        (world, address)
    }

    #[test]
    fn read_uint_reads_little_endian_fields_of_any_width() {
        let mut data = vec![0xAA; 8];
        data.extend_from_slice(&500u16.to_le_bytes());
        data.extend_from_slice(&u64::MAX.to_le_bytes());
        data.extend_from_slice(&(u128::MAX - 7).to_le_bytes());
        let (world, address) = world_with_data(data);

        assert_eq!(world.read_uint(&address, 8, 2), Some(500));
        assert_eq!(world.read_uint(&address, 10, 8), Some(u64::MAX as u128));
        assert_eq!(world.read_uint(&address, 18, 16), Some(u128::MAX - 7));
        assert_eq!(world.read_uint(&address, 0, 1), Some(0xAA));
    }

    #[test]
    fn read_int_sign_extends_narrow_fields() {
        let mut data = Vec::new();
        data.extend_from_slice(&(-3i16).to_le_bytes());
        data.extend_from_slice(&i64::MIN.to_le_bytes());
        data.extend_from_slice(&7i32.to_le_bytes());
        data.extend_from_slice(&i128::MIN.to_le_bytes());
        let (world, address) = world_with_data(data);

        assert_eq!(world.read_int(&address, 0, 2), Some(-3));
        assert_eq!(world.read_int(&address, 2, 8), Some(i64::MIN as i128));
        assert_eq!(world.read_int(&address, 10, 4), Some(7));
        assert_eq!(world.read_int(&address, 14, 16), Some(i128::MIN));
    }

    #[test]
    fn read_uint_is_none_past_the_data_a_missing_account_or_a_bad_width() {
        let (world, address) = world_with_data(vec![1, 2, 3]);
        assert_eq!(world.read_uint(&address, 2, 2), None);
        assert_eq!(world.read_uint(&address, usize::MAX, 2), None);
        assert_eq!(world.read_uint(&address, 0, 0), None);
        assert_eq!(world.read_uint(&address, 0, 17), None);
        assert_eq!(world.read_int(&address, 0, 0), None);
        assert_eq!(world.read_uint(&Pubkey::new_unique(), 0, 1), None);
    }

    #[test]
    fn airdrop_funds_a_whale() {
        let mut world = World::default();
        let whale = Pubkey::new_unique();
        let million_sol = 1_000_000 * 1_000_000_000;
        world.airdrop(&whale, million_sol).unwrap();
        world.airdrop(&Pubkey::new_unique(), million_sol).unwrap();
        assert_eq!(world.svm().get_balance(&whale), Some(million_sol));
    }

    #[test]
    fn airdrop_failure_names_the_reason_not_the_metadata() {
        let mut world = World::default();
        let error = world
            .airdrop(&Pubkey::new_unique(), u64::MAX)
            .unwrap_err()
            .to_string();
        assert!(error.contains("insufficient lamports"), "{error}");
        assert!(!error.contains("FailedTransactionMetadata"), "{error}");
    }

    #[test]
    fn process_transaction_records_success() {
        let mut world = World::default();
        let recipient = Pubkey::new_unique();
        world.airdrop(&recipient, 1_000_000_000).unwrap();
        let ix = transfer(&world.admin_pubkey(), &recipient, 1);

        let outcome = world.process_transaction(&[ix], Some("transfer")).unwrap();

        assert!(outcome.ok);
        assert_eq!(world.tx_log()[0].label.as_deref(), Some("transfer"));
    }

    #[test]
    fn process_transaction_signatures_are_stable_across_worlds() {
        let recipient = Pubkey::new_from_array([9; 32]);
        let mut left = World::default();
        let mut right = World::default();
        left.airdrop(&recipient, 1_000_000_000).unwrap();
        right.airdrop(&recipient, 1_000_000_000).unwrap();

        assert_eq!(left.admin_pubkey(), right.admin_pubkey());

        let left_ix = transfer(&left.admin_pubkey(), &recipient, 1);
        let right_ix = transfer(&right.admin_pubkey(), &recipient, 1);
        let left_outcome = left
            .process_transaction(&[left_ix], Some("stable_transfer"))
            .unwrap();
        let right_outcome = right
            .process_transaction(&[right_ix], Some("stable_transfer"))
            .unwrap();

        assert_eq!(left_outcome.signature, right_outcome.signature);
    }

    #[test]
    fn process_transaction_expect_error_records_program_failure() {
        let mut world = World::default();
        let recipient = Pubkey::new_unique();
        let ix = transfer(&world.admin_pubkey(), &recipient, u64::MAX);

        let outcome = world
            .process_transaction_expect_error(&[ix], Some("too_large_transfer"))
            .unwrap();

        assert!(!outcome.ok);
        assert!(outcome.error.is_some());
        assert_eq!(
            world.tx_log()[0].label.as_deref(),
            Some("too_large_transfer")
        );
        assert!(world.tx_log()[0].expected_error);
    }

    #[test]
    fn process_transaction_outcome_preserves_legacy_missing_signer_panic() {
        let mut world = World::default();
        let missing_authority = Keypair::new_from_array([6; 32]).pubkey();
        let recipient = Pubkey::new_unique();
        world.airdrop(&recipient, 1_000_000_000).unwrap();
        let ix = transfer(&missing_authority, &recipient, 1);

        let previous_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            world
                .process_transaction_outcome(&[ix], Some("legacy_missing_signer"))
                .unwrap();
        }));
        std::panic::set_hook(previous_hook);

        assert!(result.is_err());
        assert!(world.tx_log().is_empty());
    }

    #[test]
    fn transaction_builder_runs_instruction_with_label_and_selected_signer() {
        let mut world = World::default();
        let authority = Keypair::new_from_array([3; 32]);
        let authority_pubkey = world.register_keypair(authority);
        let recipient = Pubkey::new_from_array([4; 32]);
        world.airdrop(&authority_pubkey, 1_000_000_000).unwrap();
        world.airdrop(&recipient, 1_000_000_000).unwrap();
        let recipient_before = world.get_account(&recipient).unwrap().lamports;
        let ix = transfer(&authority_pubkey, &recipient, 7);

        let outcome = world
            .transaction()
            .label("builder_transfer")
            .instruction(ix)
            .signer(authority_pubkey)
            .expect_success()
            .send()
            .unwrap();

        assert!(outcome.ok);
        assert_eq!(outcome.label.as_deref(), Some("builder_transfer"));
        assert_eq!(world.tx_log()[0].label.as_deref(), Some("builder_transfer"));
        assert_eq!(
            world.get_account(&recipient).unwrap().lamports,
            recipient_before + 7
        );
    }

    #[test]
    fn transaction_builder_records_expected_error() {
        let mut world = World::default();
        let recipient = Pubkey::new_unique();
        let ix = transfer(&world.admin_pubkey(), &recipient, u64::MAX);

        let outcome = world
            .transaction()
            .label("builder_too_large_transfer")
            .instruction(ix)
            .expect_error()
            .send()
            .unwrap();

        assert!(!outcome.ok);
        assert!(outcome.expected_error);
        assert!(outcome.error.is_some());
        assert_eq!(
            world.tx_log()[0].label.as_deref(),
            Some("builder_too_large_transfer")
        );
        assert!(world.tx_log()[0].expected_error);
    }

    #[test]
    fn transaction_builder_can_return_raw_outcome() {
        let mut world = World::default();
        let recipient = Pubkey::new_unique();
        let ix = transfer(&world.admin_pubkey(), &recipient, u64::MAX);

        let outcome = world
            .transaction()
            .label("builder_raw_outcome")
            .instruction(ix)
            .record_outcome()
            .send()
            .unwrap();

        assert!(!outcome.ok);
        assert!(!outcome.expected_error);
        assert_eq!(
            world.tx_log()[0].label.as_deref(),
            Some("builder_raw_outcome")
        );
        assert!(!world.tx_log()[0].expected_error);
    }

    #[test]
    fn exact_signing_refuses_a_seat_it_was_not_given_even_with_the_keypair_registered() {
        let mut world = World::default();
        let ana = world.register_keypair(Keypair::new_from_array([6; 32]));
        let recipient = Pubkey::new_unique();
        world.airdrop(&ana, 1_000_000_000).unwrap();
        world.airdrop(&recipient, 1_000_000_000).unwrap();

        let error = world
            .transaction()
            .label("ana_pays")
            .instruction(transfer(&ana, &recipient, 7))
            .exact_signers()
            .send()
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("needs") && error.contains("not among the signers given"),
            "{error}"
        );
        assert!(world.tx_log().is_empty());

        // The same transaction without exact signing fills the seat from the registry.
        assert!(
            world
                .transaction()
                .instruction(transfer(&ana, &recipient, 7))
                .send()
                .unwrap()
                .ok
        );
    }

    #[test]
    fn the_same_transaction_sent_twice_lands_twice() {
        let mut world = World::default();
        let ana = world.register_keypair(Keypair::new_from_array([9; 32]));
        let recipient = Pubkey::new_unique();
        world.airdrop(&ana, 1_000_000_000).unwrap();
        world.airdrop(&recipient, 1_000_000_000).unwrap();
        let before = world.get_account(&recipient).unwrap().lamports;

        for _ in 0..2 {
            let outcome = world
                .transaction()
                .instruction(transfer(&ana, &recipient, 7))
                .signer(ana)
                .send()
                .unwrap();
            assert!(outcome.ok, "{:?}", outcome.error);
        }
        assert_eq!(world.get_account(&recipient).unwrap().lamports, before + 14);
    }

    #[test]
    fn exact_signing_sends_with_the_given_signers_and_fee_payer() {
        let mut world = World::default();
        let ana = world.register_keypair(Keypair::new_from_array([7; 32]));
        let ben = world.register_keypair(Keypair::new_from_array([8; 32]));
        let recipient = Pubkey::new_unique();
        for pubkey in [ana, ben, recipient] {
            world.airdrop(&pubkey, 1_000_000_000).unwrap();
        }
        let admin_before = world.get_account(&world.admin_pubkey()).unwrap().lamports;
        let ben_before = world.get_account(&ben).unwrap().lamports;

        let outcome = world
            .transaction()
            .instruction(transfer(&ana, &recipient, 7))
            .signer(ana)
            .fee_payer(ben)
            .exact_signers()
            .send()
            .unwrap();
        assert!(outcome.ok);
        assert_eq!(
            world.get_account(&world.admin_pubkey()).unwrap().lamports,
            admin_before
        );
        assert!(
            world.get_account(&ben).unwrap().lamports < ben_before,
            "ben paid the fee"
        );

        // A signer no instruction requires is refused, not silently added.
        let error = world
            .transaction()
            .instruction(transfer(&ana, &recipient, 7))
            .signer(ana)
            .signer(ben)
            .exact_signers()
            .send()
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("no instruction requires that signer"),
            "{error}"
        );
    }

    #[test]
    fn transaction_builder_reports_missing_required_signer() {
        let mut world = World::default();
        let missing_authority = Keypair::new_from_array([5; 32]).pubkey();
        let recipient = Pubkey::new_unique();
        world.airdrop(&recipient, 1_000_000_000).unwrap();
        let ix = transfer(&missing_authority, &recipient, 1);

        let error = world
            .transaction()
            .label("missing_authority")
            .instruction(ix)
            .expect_success()
            .send()
            .unwrap_err()
            .to_string();

        assert!(error.contains("transaction `missing_authority` requires signer"));
        assert!(error.contains("World has no registered keypair"));
        assert!(world.tx_log().is_empty());
    }

    #[derive(BorshSerialize, BorshDeserialize, Debug, PartialEq)]
    struct TinyState {
        value: u64,
    }

    #[test]
    fn borsh_account_helpers_round_trip_and_mutate() {
        let mut world = World::default();
        let address = Pubkey::new_unique();
        let owner = Pubkey::new_unique();

        world
            .set_account_with_borsh(address, owner, 10, &TinyState { value: 7 })
            .unwrap();
        assert_eq!(
            world.get_account_with_borsh::<TinyState>(&address).unwrap(),
            TinyState { value: 7 }
        );

        world
            .set_account_data_with_borsh(&address, &TinyState { value: 9 })
            .unwrap();
        world
            .mutate_account(&address, |account| account.lamports += 1)
            .unwrap();

        assert_eq!(
            world.get_account_with_borsh::<TinyState>(&address).unwrap(),
            TinyState { value: 9 }
        );
        assert_eq!(world.get_account(&address).unwrap().lamports, 11);
        assert_eq!(world.get_account(&address).unwrap().owner, owner);
    }

    #[test]
    fn sysvar_time_helpers_are_deterministic() {
        let mut world = World::default();

        world.warp_to_slot(50);
        world.warp_to_epoch(3);
        world.warp_to_timestamp(1_700_000_000);
        world.advance_clock(7, 11);

        let clock = world.clock();
        assert_eq!(clock.slot, 57);
        assert_eq!(clock.epoch, 3);
        assert_eq!(clock.unix_timestamp, 1_700_000_011);
    }
}
