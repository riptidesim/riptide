//! Re-seat bridge: drive the persona brain and the invariant evaluator against
//! the real-program [`World`].
//!
//! The kernel ([`crate::kernel`]) is pure decision/evaluation logic over an
//! abstract model. This module is the thin glue a guided `flows.rs` uses to
//! (1) build an [`AgentObservation`] from real account reads, (2) turn a chosen
//! [`RuntimeAction`] into a real transaction via an [`ActionExecutor`], and
//! (3) populate an evaluator [`Context`] from on-chain state and fire declared
//! invariants — replacing hand-rolled `ensure!` blocks.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{bail, Result};
use solana_sdk::pubkey::Pubkey;

use crate::kernel::persona::{Agent, AgentObservation, AgentRuntime, Decision, RuntimeAction};
use crate::kernel::semantics::error::EvalError;
use crate::kernel::semantics::{
    evaluate, evaluate_expression_invariants, parse, Context, InvariantDecl, SemanticsDescriptor,
    Severity, Value,
};
use crate::kernel::types::{ObservationValue, TriggerCondition};
use crate::world::{StepOutcome, TxOutcome, World};

/// Parse and evaluate a single expression source against `context`. Used by
/// generated invariant code to compute `[semantics.derived]` values into the
/// context before the declared invariants run.
pub fn eval_expr(source: &str, context: &Context) -> Result<Value> {
    let expr = parse(source).map_err(|err| anyhow::anyhow!("parse error in `{source}`: {err}"))?;
    evaluate(&expr, context).map_err(|err| anyhow::anyhow!("eval error in `{source}`: {err}"))
}

/// The protocol-open action sink. A chosen [`RuntimeAction`] is executed as a
/// real transaction against the program. Implementors (typically a generated or
/// hand-authored `flows.rs`) build the instruction from generated builders and,
/// for actor-operates-on-target instructions, [`crate::dispatch::ThirdPartyDispatch`].
/// A persona action that cannot be built because an account it reads is gone:
/// the generated `resolve` needed `account`'s data to derive `slot` of
/// `instruction`, and the account does not exist (an offer already taken, a
/// position already closed). [`step_personas`] skips such an action rather
/// than failing the iteration; anywhere else it is an error like any other.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountGone {
    pub instruction: String,
    pub account: Pubkey,
    /// The instruction slot `account` was bound to: the one that is gone.
    pub source: String,
    /// The slot that could not be derived without it.
    pub slot: String,
}

impl std::fmt::Display for AccountGone {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "resolve {}: `{}` ({}) must exist before `{}` can be derived from it",
            self.instruction, self.source, self.account, self.slot
        )
    }
}

impl std::error::Error for AccountGone {}

/// An account an action needs that the recipe gave this actor neither by an
/// export nor by a binding: the action is skipped, naming the slot.
#[derive(Debug, Clone)]
pub struct AccountUnassigned {
    pub instruction: String,
    pub slot: String,
}

impl AccountUnassigned {
    pub fn error(instruction: &str, slot: &str) -> anyhow::Error {
        Self {
            instruction: instruction.to_owned(),
            slot: slot.to_owned(),
        }
        .into()
    }
}

impl std::fmt::Display for AccountUnassigned {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{}: no export or binding gives this actor `{}`",
            self.instruction, self.slot
        )
    }
}

impl std::error::Error for AccountUnassigned {}

/// An account the adapter says an action requires (`requires = [..]`): absent,
/// the action is a skip naming it, as when an account it reads is gone.
pub fn require_account(
    world: &World,
    account: &Pubkey,
    instruction: &str,
    slot: &str,
) -> Result<()> {
    if world.get_account(account).is_some() {
        return Ok(());
    }
    Err(AccountGone {
        instruction: instruction.to_owned(),
        account: *account,
        source: slot.to_owned(),
        slot: slot.to_owned(),
    }
    .into())
}

/// The iteration metric counting persona actions skipped because an account
/// they read was gone.
pub const PERSONA_ACTIONS_SKIPPED: &str = "persona_actions_skipped";

/// The iteration metric counting persona actions sent and refused by the program.
pub const PERSONA_ACTIONS_REFUSED: &str = "persona_actions_refused";

/// The iteration metric counting the times a flow stepped the personas: none
/// in any iteration means the adapter's personas never had a turn to act.
pub const PERSONA_STEPS: &str = "persona_steps";

pub trait ActionExecutor {
    /// The actions personas may choose among this step. The brain always also
    /// considers `NoOp`, so this need not include it.
    fn action_space(&self) -> &[RuntimeAction];

    /// Execute `action` for `actor` with the persona-sized `amount`.
    fn execute(
        &mut self,
        world: &mut World,
        actor: &Pubkey,
        action: &RuntimeAction,
        amount: f64,
    ) -> Result<TxOutcome>;
}

/// Builds an [`AgentObservation`] from arbitrary on-chain reads. The
/// lending-shaped floats are optional (default `0.0`); protocol-open sims drive
/// triggers through `observe(..)` custom observations matched by
/// `TriggerCondition::ObservationCompare`.
#[derive(Debug, Default)]
pub struct ObservationBuilder {
    tick: u32,
    oracle_price: f64,
    utilization: f64,
    price_drop_from_start: f64,
    portfolio_drawdown: f64,
    available_liquidity: f64,
    custom: BTreeMap<String, ObservationValue>,
    unavailable: BTreeSet<String>,
}

impl ObservationBuilder {
    pub fn new(tick: u32) -> Self {
        Self {
            tick,
            ..Default::default()
        }
    }

    pub fn oracle_price(mut self, price: f64) -> Self {
        self.oracle_price = price;
        self
    }

    pub fn utilization(mut self, utilization: f64) -> Self {
        self.utilization = utilization;
        self
    }

    pub fn price_drop_from_start(mut self, drop: f64) -> Self {
        self.price_drop_from_start = drop;
        self
    }

    pub fn portfolio_drawdown(mut self, drawdown: f64) -> Self {
        self.portfolio_drawdown = drawdown;
        self
    }

    pub fn available_liquidity(mut self, liquidity: f64) -> Self {
        self.available_liquidity = liquidity;
        self
    }

    /// Record a custom observation a `TriggerCondition::ObservationCompare`
    /// trigger can match against.
    pub fn observe(mut self, key: impl Into<String>, value: ObservationValue) -> Self {
        let key = key.into();
        self.unavailable.remove(&key);
        self.custom.insert(key, value);
        self
    }

    /// Mark an observation as unavailable this step (the account it is read
    /// from does not exist): no trigger on it fires, and unlike a key nothing
    /// provides, a trigger on it is not an error.
    pub fn unavailable(mut self, key: impl Into<String>) -> Self {
        let key = key.into();
        self.custom.remove(&key);
        self.unavailable.insert(key);
        self
    }

    pub fn build(self) -> AgentObservation {
        let mut observation = AgentObservation::new(
            self.tick,
            self.oracle_price,
            self.utilization,
            self.price_drop_from_start,
            self.portfolio_drawdown,
            self.available_liquidity,
        );
        observation.custom_observations = self.custom;
        observation.unavailable_observations = self.unavailable;
        observation
    }
}

/// Builds an evaluator [`Context`] from on-chain state (the same offset reads a
/// hand-rolled invariant block does today), to feed
/// [`run_expression_invariants`].
#[derive(Debug, Default)]
pub struct ContextBuilder {
    context: Context,
}

impl ContextBuilder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn u128(mut self, key: impl Into<String>, value: u128) -> Self {
        self.context.insert(key.into(), Value::U128(value));
        self
    }

    pub fn i128(mut self, key: impl Into<String>, value: i128) -> Self {
        self.context.insert(key.into(), Value::I128(value));
        self
    }

    pub fn bool(mut self, key: impl Into<String>, value: bool) -> Self {
        self.context.insert(key.into(), Value::Bool(value));
        self
    }

    pub fn build(self) -> Context {
        self.context
    }
}

/// Evaluate the declared invariants against `context`, record every fire on the
/// world (string markers, as `record_invariant_fire` expects), and fail the
/// iteration on the first `Error`-severity fire. `Warn` fires are recorded but
/// do not stop the run, so they land on the risk surface as a gradient.
pub fn run_expression_invariants(
    world: &mut World,
    descriptor: &SemanticsDescriptor,
    context: &Context,
    tick: u32,
) -> Result<()> {
    let fires = evaluate_expression_invariants(descriptor, context, tick)
        .map_err(|err| anyhow::anyhow!("invariant evaluation failed at tick {tick}: {err}"))?;
    for fire in &fires {
        world.record_invariant_fire(&fire.name);
    }
    if let Some(fatal) = fires.iter().find(|fire| fire.severity == Severity::Error) {
        bail!("invariant `{}` violated at tick {}", fatal.name, fatal.tick);
    }
    Ok(())
}

/// Compute the `derived` values, in order, into `context`, then judge each of
/// the descriptor's invariants on its own, recording every fire on the world.
///
/// An invariant whose expression cannot be evaluated (a derived value divided
/// by zero, a field the context lacks) does not stop the others: their fires
/// are still recorded. The iteration then fails, naming every invariant that
/// was violated at `Error` severity and every one that could not be judged,
/// with the derived value and error behind it. `Warn` fires alone do not fail.
pub fn check_semantics(
    world: &mut World,
    descriptor: &SemanticsDescriptor,
    derived: &[(&str, &str)],
    context: Context,
    tick: u32,
) -> Result<()> {
    let mut violated = Vec::new();
    let mut unjudged = Vec::new();
    for (invariant, judgement) in judge(descriptor, derived, context)? {
        match judgement {
            Judgement::Held => {}
            Judgement::Broken => {
                world.record_invariant_fire(&invariant.name);
                if invariant.severity == Severity::Error {
                    violated.push(format!(
                        "invariant `{}` violated at tick {tick}",
                        invariant.name
                    ));
                }
            }
            Judgement::Unjudged(reason) => unjudged.push(format!(
                "invariant `{}` could not be judged at tick {tick}: {reason}",
                invariant.name
            )),
        }
    }
    let problems: Vec<String> = violated.into_iter().chain(unjudged).collect();
    if !problems.is_empty() {
        bail!("{}", problems.join("; "));
    }
    Ok(())
}

/// Judge the descriptor's invariants after flow step `step` and record what
/// each found ([`World::record_invariant_step`]). Nothing here stops the
/// iteration: a breach is recorded and the run goes on, so a later step can
/// show whether it recovered, and the end-of-run check still runs. An
/// invariant that cannot be judged at this step (an account not created yet,
/// an undefined derived value) is unavailable there, not broken.
pub fn check_semantics_step(
    world: &mut World,
    descriptor: &SemanticsDescriptor,
    derived: &[(&str, &str)],
    context: Context,
    step: u64,
) -> Result<()> {
    for (invariant, judgement) in judge(descriptor, derived, context)? {
        let outcome = match judgement {
            Judgement::Held => StepOutcome::Held,
            Judgement::Broken => StepOutcome::Breached,
            Judgement::Unjudged(_) => StepOutcome::Unavailable,
        };
        world.record_invariant_step(&invariant.name, step, outcome);
    }
    Ok(())
}

enum Judgement {
    Held,
    Broken,
    Unjudged(String),
}

/// Each invariant of `descriptor` with what the context says of it, after the
/// derived values are computed in order (a failing one is left undefined).
fn judge<'d>(
    descriptor: &'d SemanticsDescriptor,
    derived: &[(&str, &str)],
    mut context: Context,
) -> Result<Vec<(&'d InvariantDecl, Judgement)>> {
    let mut undefined: BTreeMap<String, String> = BTreeMap::new();
    for (name, source) in derived {
        let expr =
            parse(source).map_err(|err| anyhow::anyhow!("parse error in `{source}`: {err}"))?;
        match evaluate(&expr, &context) {
            Ok(value) => {
                context.insert((*name).to_string(), value);
            }
            Err(err) => {
                let reason = cause(&err, &undefined)
                    .unwrap_or_else(|| format!("derived `{name}` = `{source}` failed: {err}"));
                undefined.insert((*name).to_string(), reason);
            }
        }
    }
    Ok(descriptor
        .invariants
        .iter()
        .map(|invariant| {
            let judgement = match evaluate(&invariant.expr, &context) {
                Ok(Value::Bool(true)) => Judgement::Held,
                Ok(Value::Bool(false)) => Judgement::Broken,
                Ok(other) => Judgement::Unjudged(format!(
                    "`{}` is a {}, not a bool",
                    invariant.source,
                    other.kind_name()
                )),
                Err(err) => {
                    Judgement::Unjudged(cause(&err, &undefined).unwrap_or_else(|| err.to_string()))
                }
            };
            (invariant, judgement)
        })
        .collect())
}

/// The original failure when `err` is only the echo of an earlier derived
/// value that failed: the name it does not know is that value.
fn cause(err: &EvalError, undefined: &BTreeMap<String, String>) -> Option<String> {
    match err {
        EvalError::UnknownIdentifier { name, .. } => undefined.get(name).cloned(),
        _ => None,
    }
}

/// One persona step over `agents`: observe → `decide(available_actions)` →
/// execute. `actors[i]` is the on-chain signer for `agents[i]`. A `NoOp`
/// decision executes nothing. Returns each agent's decision so the caller can
/// record metrics. The persona brain stays pure — account construction lives in
/// the caller's [`ActionExecutor`].
pub fn step_personas(
    world: &mut World,
    runtime: &mut AgentRuntime,
    agents: &mut [Agent],
    actors: &[Pubkey],
    observe: impl Fn(&mut World, &Agent) -> AgentObservation,
    executor: &mut dyn ActionExecutor,
) -> Result<Vec<Decision>> {
    if actors.len() != agents.len() {
        bail!(
            "step_personas: {} actors for {} agents",
            actors.len(),
            agents.len()
        );
    }
    world.count_metric(PERSONA_STEPS);
    // Fresh blockhash per step so a persona repeating the same fixed-size action
    // across flows does not dedup to `AlreadyProcessed` in LiteSVM.
    world.expire_blockhash();
    let action_space = executor.action_space().to_vec();
    let mut decisions: Vec<Option<Decision>> = vec![None; agents.len()];
    for idx in runtime.acting_order(agents.len()) {
        let agent = &mut agents[idx];
        let observation = observe(world, agent);
        if let Some(key) = missing_trigger_observation(agent, &observation) {
            bail!(
                "persona `{}` has a trigger on observation `{key}`, but observe() did not provide it: \
                 declare it in the adapter read from an account (`[observations.{key}] type = \"uint\", from = \"<account>.<field>\"`) and rerun `riptide sim generate`, \
                 or add `.observe(\"{key}\", ObservationValue::..)` to the ObservationBuilder in flows.rs `observe`",
                agent.policy.persona_id
            );
        }
        for trigger in &agent.policy.triggers {
            if let TriggerCondition::ObservationCompare { key, .. } = &trigger.condition {
                let available = observation.custom_observations.contains_key(key);
                world.record_trigger_observation(
                    &agent.agent_id,
                    &agent.policy.persona_id,
                    key,
                    available,
                );
            }
        }
        let decision = runtime.decide(agent, &observation, &action_space);
        if !matches!(decision.chosen, RuntimeAction::NoOp) {
            let ambient = world.act_as(Some(agent.policy.persona_id.clone()));
            let executed = executor.execute(world, &actors[idx], &decision.chosen, decision.amount);
            world.act_as(ambient);
            match executed {
                // A refused transaction reached the program but did nothing:
                // counted as refused, not as an action taken.
                Ok(outcome) if outcome.ok => agent.total_actions += 1,
                Ok(_) => world.count_metric(PERSONA_ACTIONS_REFUSED),
                Err(err) => {
                    let reason = if let Some(gone) = err.downcast_ref::<AccountGone>() {
                        crate::world::SkipReason {
                            instruction: gone.instruction.clone(),
                            persona: agent.policy.persona_id.clone(),
                            missing: gone.source.clone(),
                            needed_for: gone.slot.clone(),
                            unassigned: false,
                        }
                    } else if let Some(unassigned) = err.downcast_ref::<AccountUnassigned>() {
                        crate::world::SkipReason {
                            instruction: unassigned.instruction.clone(),
                            persona: agent.policy.persona_id.clone(),
                            missing: unassigned.slot.clone(),
                            needed_for: unassigned.slot.clone(),
                            unassigned: true,
                        }
                    } else {
                        return Err(err);
                    };
                    world.count_metric(PERSONA_ACTIONS_SKIPPED);
                    world.record_skip(&reason.instruction);
                    world.record_skip_reason(reason);
                }
            }
        }
        decisions[idx] = Some(decision);
    }
    Ok(decisions.into_iter().flatten().collect())
}

/// The first observation key one of `agent`'s triggers compares that
/// `observation` does not carry: a trigger on it could never fire.
fn missing_trigger_observation(agent: &Agent, observation: &AgentObservation) -> Option<String> {
    agent
        .policy
        .triggers
        .iter()
        .find_map(|trigger| match &trigger.condition {
            TriggerCondition::ObservationCompare { key, .. }
                if !observation.custom_observations.contains_key(key)
                    && !observation.unavailable_observations.contains(key) =>
            {
                Some(key.clone())
            }
            _ => None,
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kernel::semantics::Severity;
    use crate::kernel::types::{
        ComparisonOp, Policy, PositionSizing, PositionSizingStrategy, Trigger, TriggerValue,
    };

    fn policy(action: &str) -> Policy {
        Policy {
            persona_id: "test".into(),
            persona_label: "Test".into(),
            action_rate_multiplier: 1.0,
            risk_tolerance: 0.5,
            action_weights: BTreeMap::from([(action.to_string(), 1.0)]),
            triggers: Vec::new(),
            position_sizing: PositionSizing {
                strategy: PositionSizingStrategy::Fixed,
                params: BTreeMap::from([("amount".into(), 10.0)]),
            },
            max_exposure: 1.0,
            persona_args: BTreeMap::new(),
        }
    }

    #[derive(Default)]
    struct CountingExecutor {
        space: Vec<RuntimeAction>,
        executed: Vec<(String, f64)>,
    }

    impl ActionExecutor for CountingExecutor {
        fn action_space(&self) -> &[RuntimeAction] {
            &self.space
        }

        fn execute(
            &mut self,
            _world: &mut World,
            _actor: &Pubkey,
            action: &RuntimeAction,
            amount: f64,
        ) -> Result<TxOutcome> {
            self.executed.push((action.as_str().to_string(), amount));
            Ok(TxOutcome {
                label: Some(action.as_str().to_string()),
                ok: true,
                expected_error: false,
                signature: String::new(),
                error: None,
                logs: Vec::new(),
                compute_units_consumed: 0,
                instructions: Vec::new(),
                actor: None,
                error_name: None,
                refusal: None,
            })
        }
    }

    #[test]
    fn step_personas_executes_the_chosen_protocol_action() {
        let mut world = World::new(Pubkey::new_unique());
        let mut runtime = AgentRuntime::new(7);
        let mut agents = vec![Agent::new("a", policy("open_swap"), 1_000.0)];
        let actors = vec![Pubkey::new_unique()];
        let mut executor = CountingExecutor {
            space: vec![RuntimeAction::Custom("open_swap".into())],
            executed: Vec::new(),
        };

        let decisions = step_personas(
            &mut world,
            &mut runtime,
            &mut agents,
            &actors,
            |_world, _agent| ObservationBuilder::new(1).build(),
            &mut executor,
        )
        .unwrap();

        assert_eq!(decisions.len(), 1);
        assert_eq!(
            decisions[0].chosen,
            RuntimeAction::Custom("open_swap".into())
        );
        assert_eq!(executor.executed, vec![("open_swap".to_string(), 10.0)]);
        assert_eq!(agents[0].total_actions, 1);
        assert_eq!(
            world.iteration_metrics().get(PERSONA_STEPS),
            Some(&1.0),
            "the step is counted, so a run can tell that personas had a turn"
        );
    }

    /// Sends one real transfer per action, as the generated executor sends instructions.
    struct SendingExecutor {
        space: Vec<RuntimeAction>,
    }

    impl ActionExecutor for SendingExecutor {
        fn action_space(&self) -> &[RuntimeAction] {
            &self.space
        }

        fn execute(
            &mut self,
            world: &mut World,
            _actor: &Pubkey,
            action: &RuntimeAction,
            _amount: f64,
        ) -> Result<TxOutcome> {
            let admin = world.admin_pubkey();
            world
                .transaction()
                .instruction(solana_system_interface::instruction::transfer(
                    &admin,
                    &Pubkey::new_unique(),
                    1_000_000,
                ))
                .label(action.as_str())
                .record_outcome()
                .send()
        }
    }

    #[test]
    fn who_acts_first_in_a_step_is_drawn_from_the_seed_not_the_roster() {
        let mut world = World::new(Pubkey::new_unique());
        let mut runtime = AgentRuntime::for_iteration([3; 32]);
        let mut second = policy("open_swap");
        second.persona_id = "second".into();
        let mut agents = vec![
            Agent::new("a", policy("open_swap"), 1_000.0),
            Agent::new("b", second, 1_000.0),
        ];
        let actors = [Pubkey::new_unique(), Pubkey::new_unique()];
        let mut executor = SendingExecutor {
            space: vec![RuntimeAction::Custom("open_swap".into())],
        };

        let mut firsts = Vec::new();
        for _ in 0..40 {
            let before = world.tx_log().len();
            let decisions = step_personas(
                &mut world,
                &mut runtime,
                &mut agents,
                &actors,
                |_world, _agent| ObservationBuilder::new(1).build(),
                &mut executor,
            )
            .unwrap();
            assert_eq!(
                decisions.len(),
                2,
                "one decision per agent, in roster order"
            );
            firsts.push(world.tx_log()[before].actor.clone().unwrap());
        }

        assert!(firsts.iter().any(|actor| actor == "test"));
        assert!(firsts.iter().any(|actor| actor == "second"));
    }

    fn compare_trigger(key: &str) -> Trigger {
        Trigger {
            condition: TriggerCondition::ObservationCompare {
                key: key.into(),
                op: ComparisonOp::Lt,
                value: TriggerValue::UInt(50),
            },
            response: "open_swap".into(),
            severity: 1,
            cooldown_ticks: 0,
            weight_boost: Some(5.0),
        }
    }

    #[test]
    fn a_trigger_on_an_observation_observe_never_provides_fails_the_step_by_name() {
        let mut idle = policy("open_swap");
        idle.action_weights.insert("no_op".into(), 1_000.0);
        idle.triggers = vec![compare_trigger("vault_a")];
        let step_in = |mut world: World, provide: Option<bool>| {
            let mut agents = vec![Agent::new("a", idle.clone(), 1_000.0)];
            let decisions = step_personas(
                &mut world,
                &mut AgentRuntime::new(7),
                &mut agents,
                &[Pubkey::new_unique()],
                |_world, _agent| {
                    let builder = ObservationBuilder::new(1);
                    match provide {
                        Some(true) => builder.observe("vault_a", ObservationValue::UInt(10)),
                        Some(false) => builder.unavailable("vault_a"),
                        None => builder,
                    }
                    .build()
                },
                &mut CountingExecutor {
                    space: vec![RuntimeAction::Custom("open_swap".into())],
                    executed: Vec::new(),
                },
            );
            decisions.map(|decisions| {
                (
                    decisions[0].chosen.clone(),
                    world.iteration_trigger_observations(),
                )
            })
        };
        let step = |provide: Option<bool>| {
            step_in(World::new(Pubkey::new_unique()), provide).map(|(chosen, _)| chosen)
        };

        let err = step(None).unwrap_err().to_string();
        assert!(err.contains("trigger on observation `vault_a`"), "{err}");
        assert_eq!(
            step(Some(true)).unwrap(),
            RuntimeAction::Custom("open_swap".into()),
            "a fired trigger's response wins over the heavy no_op weight"
        );
        assert_eq!(
            step(Some(false)).unwrap(),
            RuntimeAction::NoOp,
            "an unavailable observation (its account does not exist) fires no trigger and is no error"
        );
        let seen = |provide| {
            step_in(World::new(Pubkey::new_unique()), provide)
                .unwrap()
                .1
        };
        assert_eq!(
            seen(Some(false)),
            vec![crate::world::TriggerObservation {
                actor: "a".into(),
                persona: "test".into(),
                key: "vault_a".into(),
                observed: false,
            }],
            "a trigger key that never had a value is recorded as unobserved"
        );
        assert!(seen(Some(true))[0].observed, "an observed one as observed");
    }

    #[test]
    fn a_persona_s_transactions_are_sent_as_that_persona() {
        let mut world = World::new(Pubkey::new_unique());
        let mut runtime = AgentRuntime::new(7);
        let mut agents = vec![Agent::new("a", policy("open_swap"), 1_000.0)];
        let mut executor = SendingExecutor {
            space: vec![RuntimeAction::Custom("open_swap".into())],
        };

        step_personas(
            &mut world,
            &mut runtime,
            &mut agents,
            &[Pubkey::new_unique()],
            |_world, _agent| ObservationBuilder::new(1).build(),
            &mut executor,
        )
        .unwrap();

        let sent = world.tx_log().last().unwrap();
        assert_eq!(
            sent.actor.as_deref(),
            Some("test"),
            "the persona id of policy(..)"
        );
        let after = world.act_as(None);
        assert_eq!(after, None, "the persona step leaves no actor behind");
    }

    /// Fails every action the way the generated `resolve` does when the
    /// account it reads is gone, or with an ordinary error.
    struct FailingExecutor {
        space: Vec<RuntimeAction>,
        gone: bool,
    }

    impl ActionExecutor for FailingExecutor {
        fn action_space(&self) -> &[RuntimeAction] {
            &self.space
        }

        fn execute(
            &mut self,
            _world: &mut World,
            _actor: &Pubkey,
            _action: &RuntimeAction,
            _amount: f64,
        ) -> Result<TxOutcome> {
            if self.gone {
                Err(AccountGone {
                    instruction: "take_offer".into(),
                    account: Pubkey::new_unique(),
                    source: "offer".into(),
                    slot: "maker".into(),
                }
                .into())
            } else {
                bail!("resolve take_offer: account is too short")
            }
        }
    }

    struct UnassignedExecutor {
        space: Vec<RuntimeAction>,
    }

    impl ActionExecutor for UnassignedExecutor {
        fn action_space(&self) -> &[RuntimeAction] {
            &self.space
        }

        fn execute(
            &mut self,
            _world: &mut World,
            _actor: &Pubkey,
            _action: &RuntimeAction,
            _amount: f64,
        ) -> Result<TxOutcome> {
            Err(AccountUnassigned::error("take_offer", "offer"))
        }
    }

    #[test]
    fn an_action_whose_account_the_recipe_never_gave_the_actor_is_a_skip_naming_it() {
        let mut world = World::new(Pubkey::new_unique());
        let mut agents = vec![Agent::new("a", policy("take_offer"), 1_000.0)];
        step_personas(
            &mut world,
            &mut AgentRuntime::new(7),
            &mut agents,
            &[Pubkey::new_unique()],
            |_world, _agent| ObservationBuilder::new(1).build(),
            &mut UnassignedExecutor {
                space: vec![RuntimeAction::Custom("take_offer".into())],
            },
        )
        .unwrap();
        assert_eq!(agents[0].total_actions, 0);
        assert_eq!(
            serde_json::to_value(world.iteration_skip_reasons()).unwrap(),
            serde_json::json!([{
                "instruction": "take_offer",
                "persona": policy("take_offer").persona_id,
                "missing": "offer",
                "needed_for": "offer",
                "unassigned": true,
                "count": 1
            }])
        );
    }

    #[test]
    fn an_action_whose_account_is_gone_is_skipped_and_counted_not_fatal() {
        let step = |gone: bool| {
            let mut world = World::new(Pubkey::new_unique());
            let mut agents = vec![Agent::new("a", policy("take_offer"), 1_000.0)];
            let result = step_personas(
                &mut world,
                &mut AgentRuntime::new(7),
                &mut agents,
                &[Pubkey::new_unique()],
                |_world, _agent| ObservationBuilder::new(1).build(),
                &mut FailingExecutor {
                    space: vec![RuntimeAction::Custom("take_offer".into())],
                    gone,
                },
            );
            (result.map(|_| ()), agents[0].total_actions, world)
        };

        let (result, actions, world) = step(true);
        assert!(result.is_ok());
        assert_eq!(actions, 0, "a skipped action is not an action taken");
        assert_eq!(
            world.iteration_metrics().get(PERSONA_ACTIONS_SKIPPED),
            Some(&1.0)
        );
        assert_eq!(
            world.iteration_skips().get("take_offer"),
            Some(&1),
            "the skip names the instruction it would have sent"
        );
        let persona = policy("take_offer").persona_id;
        assert_eq!(
            serde_json::to_value(world.iteration_skip_reasons()).unwrap(),
            serde_json::json!([{
                "instruction": "take_offer",
                "persona": persona,
                "missing": "offer",
                "needed_for": "maker",
                "count": 1
            }]),
            "and says who skipped it, which account was gone and what it was needed for"
        );

        let (result, _, _) = step(false);
        assert!(
            result.unwrap_err().to_string().contains("too short"),
            "any other error still fails the step"
        );
    }

    #[test]
    fn a_refused_action_is_counted_as_refused_not_as_an_action_taken() {
        struct RefusingExecutor(Vec<RuntimeAction>);

        impl ActionExecutor for RefusingExecutor {
            fn action_space(&self) -> &[RuntimeAction] {
                &self.0
            }

            fn execute(
                &mut self,
                _world: &mut World,
                _actor: &Pubkey,
                action: &RuntimeAction,
                _amount: f64,
            ) -> Result<TxOutcome> {
                Ok(TxOutcome {
                    label: Some(action.as_str().to_string()),
                    ok: false,
                    expected_error: false,
                    signature: String::new(),
                    error: Some("custom program error: 0xbc4".into()),
                    logs: Vec::new(),
                    compute_units_consumed: 0,
                    instructions: Vec::new(),
                    actor: None,
                    error_name: Some("AccountNotInitialized".into()),
                    refusal: None,
                })
            }
        }

        let mut world = World::new(Pubkey::new_unique());
        let mut agents = vec![Agent::new("a", policy("repay"), 1_000.0)];
        step_personas(
            &mut world,
            &mut AgentRuntime::new(7),
            &mut agents,
            &[Pubkey::new_unique()],
            |_world, _agent| ObservationBuilder::new(1).build(),
            &mut RefusingExecutor(vec![RuntimeAction::Custom("repay".into())]),
        )
        .unwrap();
        assert_eq!(agents[0].total_actions, 0);
        assert_eq!(
            world.iteration_metrics().get(PERSONA_ACTIONS_REFUSED),
            Some(&1.0)
        );
    }

    #[test]
    fn an_invariant_that_cannot_be_judged_does_not_hide_another_ones_breach() {
        // Everyone withdrew: supply is 0, so the share price is undefined. The
        // vault still owes 100 against 90 of assets: solvency is broken.
        let mut world = World::new(Pubkey::new_unique());
        let mut descriptor = SemanticsDescriptor::new();
        descriptor
            .invariant("share_price_floor", "share_price >= 1", Severity::Error)
            .unwrap();
        descriptor
            .invariant("solvent", "assets >= liabilities", Severity::Error)
            .unwrap();
        descriptor
            .invariant("fee_bounded", "fee_bps <= 1000", Severity::Warn)
            .unwrap();
        let ctx = ContextBuilder::new()
            .u128("assets", 90)
            .u128("liabilities", 100)
            .u128("supply", 0)
            .u128("fee_bps", 30)
            .build();
        let derived = [
            ("share_price", "assets / supply"),
            ("share_price_bps", "share_price * 10000"),
        ];
        let err = check_semantics(&mut world, &descriptor, &derived, ctx, 7).unwrap_err();
        assert_eq!(world.iteration_invariant_fires(), &["solvent".to_string()]);
        let message = err.to_string();
        assert!(
            message.starts_with("invariant `solvent` violated at tick 7; "),
            "{message}"
        );
        assert!(
            message.contains(
                "invariant `share_price_floor` could not be judged at tick 7: derived `share_price` = `assets / supply` failed: "
            ),
            "{message}"
        );
        assert!(message.to_lowercase().contains("zero"), "{message}");

        // A value derived from the undefined one names the original failure.
        let mut chained = SemanticsDescriptor::new();
        chained
            .invariant("bps_floor", "share_price_bps >= 10000", Severity::Warn)
            .unwrap();
        let ctx = ContextBuilder::new()
            .u128("assets", 90)
            .u128("supply", 0)
            .build();
        let err = check_semantics(&mut world, &chained, &derived, ctx, 8).unwrap_err();
        assert!(
            err.to_string()
                .contains("`bps_floor` could not be judged at tick 8: derived `share_price` = `assets / supply`"),
            "{err}"
        );

        // All judged and holding, or only warnings: the iteration goes on.
        let mut fresh = World::new(Pubkey::new_unique());
        let ctx = ContextBuilder::new()
            .u128("assets", 100)
            .u128("liabilities", 100)
            .u128("supply", 100)
            .u128("fee_bps", 2000)
            .build();
        check_semantics(&mut fresh, &descriptor, &derived, ctx, 9).unwrap();
        assert_eq!(
            fresh.iteration_invariant_fires(),
            &["fee_bounded".to_string()]
        );
    }

    #[test]
    fn a_step_check_records_a_breach_and_its_recovery_and_never_stops_the_run() {
        let mut world = World::new(Pubkey::new_unique());
        let mut descriptor = SemanticsDescriptor::new();
        descriptor
            .invariant("solvent", "assets >= liabilities", Severity::Error)
            .unwrap();
        descriptor
            .invariant("price_floor", "share_price >= 1", Severity::Warn)
            .unwrap();
        let derived = [("share_price", "assets / supply")];
        let state = |assets: u128, supply: u128| {
            ContextBuilder::new()
                .u128("assets", assets)
                .u128("liabilities", 100)
                .u128("supply", supply)
                .build()
        };
        // Step 0 holds; step 1 Ana's vault falls to 90 and supply is 0; step 2
        // it is back to 100; step 3 holds again.
        check_semantics_step(&mut world, &descriptor, &derived, state(100, 100), 0).unwrap();
        check_semantics_step(&mut world, &descriptor, &derived, state(90, 0), 1).unwrap();
        check_semantics_step(&mut world, &descriptor, &derived, state(100, 50), 2).unwrap();
        check_semantics_step(&mut world, &descriptor, &derived, state(100, 50), 3).unwrap();
        let steps: Vec<(String, u64, StepOutcome)> = world
            .iteration_invariant_steps()
            .iter()
            .map(|entry| (entry.invariant.clone(), entry.step, entry.outcome))
            .collect();
        assert_eq!(
            steps,
            vec![
                ("solvent".to_string(), 1, StepOutcome::Breached),
                ("price_floor".to_string(), 1, StepOutcome::Unavailable),
                ("solvent".to_string(), 2, StepOutcome::Held),
                ("price_floor".to_string(), 2, StepOutcome::Held),
            ]
        );
        // The breach stays on the iteration though it recovered.
        assert_eq!(world.iteration_invariant_fires(), &["solvent".to_string()]);
    }

    #[test]
    fn run_expression_invariants_records_warn_and_fails_on_error() {
        let mut world = World::new(Pubkey::new_unique());

        // Warn fire: recorded, does not fail.
        let mut warn = SemanticsDescriptor::new();
        warn.invariant("soft", "x >= 1", Severity::Warn).unwrap();
        let ctx = ContextBuilder::new().u128("x", 0).build();
        run_expression_invariants(&mut world, &warn, &ctx, 3).unwrap();
        assert_eq!(world.iteration_invariant_fires(), &["soft".to_string()]);

        // Error fire: recorded and fails the iteration.
        let mut hard = SemanticsDescriptor::new();
        hard.invariant("hard", "y >= 1", Severity::Error).unwrap();
        let ctx = ContextBuilder::new().u128("y", 0).build();
        let err = run_expression_invariants(&mut world, &hard, &ctx, 4).unwrap_err();
        assert!(err.to_string().contains("invariant `hard` violated"));
        assert!(world
            .iteration_invariant_fires()
            .contains(&"hard".to_string()));
    }
}
