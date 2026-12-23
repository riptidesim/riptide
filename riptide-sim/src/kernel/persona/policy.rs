use rand::{rngs::StdRng, Rng};

use crate::kernel::types::Policy;

use super::{runtime::AgentObservation, state::Agent, triggers::FiredTrigger};

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum RuntimeAction {
    Deposit,
    Withdraw,
    Borrow,
    Repay,
    Liquidate,
    Custom(String),
    NoOp,
}

impl RuntimeAction {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Deposit => "deposit",
            Self::Withdraw => "withdraw",
            Self::Borrow => "borrow",
            Self::Repay => "repay",
            Self::Liquidate => "liquidate",
            Self::Custom(name) => name.as_str(),
            Self::NoOp => "no_op",
        }
    }
}

pub const LENDING_RUNTIME_ACTIONS: &[RuntimeAction] = &[
    RuntimeAction::Deposit,
    RuntimeAction::Withdraw,
    RuntimeAction::Borrow,
    RuntimeAction::Repay,
    RuntimeAction::Liquidate,
];

#[derive(Debug, Clone, PartialEq)]
pub struct ActionScore {
    pub action: RuntimeAction,
    pub score: f64,
    pub amount: f64,
    /// A fired trigger's response named this action this step.
    pub triggered: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Decision {
    pub chosen: RuntimeAction,
    pub amount: f64,
    pub fired_triggers: Vec<FiredTrigger>,
}

fn sizing_amount(policy: &Policy, agent: &Agent) -> f64 {
    match policy.position_sizing.strategy {
        crate::kernel::types::PositionSizingStrategy::Fixed => policy
            .position_sizing
            .params
            .get("amount")
            .copied()
            .unwrap_or(0.0),
        crate::kernel::types::PositionSizingStrategy::Proportional => {
            let percent = policy
                .position_sizing
                .params
                .get("percent")
                .copied()
                .unwrap_or(0.0);
            (agent.cash_balance * percent).max(0.0)
        }
    }
}

fn response_matches_action(response: &str, action: &RuntimeAction) -> bool {
    let normalized = response.trim().to_ascii_lowercase();
    // Exact names: `refund_offer` must not also boost `refund`.
    if let RuntimeAction::Custom(name) = action {
        return normalized == *name;
    }

    match normalized.as_str() {
        "deposit" => action == &RuntimeAction::Deposit,
        "withdraw" => action == &RuntimeAction::Withdraw,
        "borrow" => action == &RuntimeAction::Borrow,
        "repay" => action == &RuntimeAction::Repay,
        "liquidate" => action == &RuntimeAction::Liquidate,
        "hold" | "wait" | "no_op" | "noop" => action == &RuntimeAction::NoOp,
        "panic_exit" | "reduce_exposure" => {
            action == &RuntimeAction::Withdraw || action == &RuntimeAction::Repay
        }
        "rotate_capital" => action == &RuntimeAction::Withdraw || action == &RuntimeAction::Deposit,
        _ => normalized == action.as_str(),
    }
}

pub fn score_actions(
    policy: &Policy,
    available_actions: &[RuntimeAction],
    agent: &Agent,
    observation: &AgentObservation,
    fired_triggers: &[FiredTrigger],
) -> Vec<ActionScore> {
    let amount = sizing_amount(policy, agent);
    let mut actions = available_actions.to_vec();
    if !actions.contains(&RuntimeAction::NoOp) {
        actions.push(RuntimeAction::NoOp);
    }

    actions
        .into_iter()
        .map(|action| {
            let mut score = policy
                .action_weights
                .get(action.as_str())
                .copied()
                .unwrap_or_default();
            let trigger_modifier = fired_triggers
                .iter()
                .filter(|trigger| response_matches_action(&trigger.response, &action))
                .map(|trigger| trigger.score_boost)
                .sum::<f64>();
            if action != RuntimeAction::NoOp {
                score *= policy.action_rate_multiplier.max(0.0);
            }
            score += trigger_modifier;
            let triggered = trigger_modifier > 0.0;

            match action {
                RuntimeAction::Deposit if amount > agent.cash_balance => score = 0.0,
                RuntimeAction::Withdraw if agent.position.collateral <= 0.0 => score = 0.0,
                RuntimeAction::Borrow
                    if observation.exposure_ratio(agent) >= policy.max_exposure =>
                {
                    score = 0.0
                }
                RuntimeAction::Borrow
                    if amount <= 0.0 || amount > observation.available_liquidity =>
                {
                    score = 0.0
                }
                RuntimeAction::Repay
                    if agent.position.debt <= 0.0 || amount > agent.cash_balance =>
                {
                    score = 0.0
                }
                RuntimeAction::Liquidate if !observation.can_liquidate => score = 0.0,
                RuntimeAction::Custom(_) => {}
                _ => {}
            }

            if !score.is_finite() {
                score = 0.0;
            }

            ActionScore {
                action,
                score,
                amount,
                triggered: triggered && score > 0.0,
            }
        })
        .collect()
}

/// One persona decision. A fired trigger is a reaction, so the best-scoring
/// action its response names wins outright. Otherwise the persona samples one
/// action in proportion to its score: `action_weights` are relative
/// frequencies over the actions available this step, and an action gated to
/// zero is never drawn. Deterministic for a given `rng` state.
pub fn choose(
    scores: &[ActionScore],
    fired_triggers: Vec<FiredTrigger>,
    rng: &mut StdRng,
) -> Decision {
    let weight = |score: &ActionScore| {
        if score.score.is_finite() && score.score > 0.0 {
            score.score
        } else {
            0.0
        }
    };
    // A tie between reactions is broken by the seeded draw, so no action wins
    // every tie just for coming last in the action space.
    let best = scores
        .iter()
        .filter(|score| score.triggered)
        .map(weight)
        .fold(0.0_f64, f64::max);
    let tied: Vec<&ActionScore> = scores
        .iter()
        .filter(|score| score.triggered && best > 0.0 && weight(score) == best)
        .collect();
    let reaction = match tied.len() {
        0 => None,
        1 => Some(tied[0]),
        n => Some(tied[rng.random_range(0..n)]),
    };
    let chosen = reaction.or_else(|| {
        let total: f64 = scores.iter().map(weight).sum();
        if total <= 0.0 {
            return None;
        }
        let mut draw = rng.random_range(0.0..total);
        scores
            .iter()
            .filter(|score| weight(score) > 0.0)
            .find(|score| {
                draw -= weight(score);
                draw < 0.0
            })
            .or_else(|| scores.iter().rfind(|score| weight(score) > 0.0))
    });

    match chosen {
        Some(score) => Decision {
            chosen: score.action.clone(),
            amount: score.amount,
            fired_triggers,
        },
        None => Decision {
            chosen: RuntimeAction::NoOp,
            amount: 0.0,
            fired_triggers,
        },
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::kernel::{
        persona::{runtime::AgentObservation, state::Agent},
        types::{Policy, PositionSizing, PositionSizingStrategy},
    };

    fn sample_policy() -> Policy {
        Policy {
            persona_id: "steady-lp".into(),
            persona_label: "Steady LP".into(),
            action_rate_multiplier: 1.0,
            risk_tolerance: 0.4,
            action_weights: BTreeMap::from([
                ("deposit".into(), 0.8),
                ("borrow".into(), 0.2),
                ("withdraw".into(), 0.3),
                ("repay".into(), 0.6),
                ("liquidate".into(), 0.1),
            ]),
            triggers: Vec::new(),
            position_sizing: PositionSizing {
                strategy: PositionSizingStrategy::Fixed,
                params: BTreeMap::from([("amount".into(), 100.0)]),
            },
            max_exposure: 0.5,
            persona_args: BTreeMap::new(),
        }
    }

    fn score(action: RuntimeAction, score: f64) -> ActionScore {
        ActionScore {
            action,
            score,
            amount: 100.0,
            triggered: false,
        }
    }

    #[test]
    fn choose_never_draws_a_nan_or_zero_score() {
        let mut rng = rand::SeedableRng::seed_from_u64(3);
        for _ in 0..200 {
            let decision = choose(
                &[
                    score(RuntimeAction::Deposit, f64::NAN),
                    score(RuntimeAction::Withdraw, 0.0),
                    score(RuntimeAction::Repay, 0.5),
                ],
                Vec::new(),
                &mut rng,
            );
            assert_eq!(decision.chosen, RuntimeAction::Repay);
        }
    }

    #[test]
    fn choose_samples_actions_in_proportion_to_their_weights() {
        let mut rng = rand::SeedableRng::seed_from_u64(7);
        let scores = [
            score(RuntimeAction::Custom("contribute".into()), 3.0),
            score(RuntimeAction::Custom("refund".into()), 1.0),
        ];
        let refunds = (0..4_000)
            .filter(|_| {
                choose(&scores, Vec::new(), &mut rng).chosen
                    == RuntimeAction::Custom("refund".into())
            })
            .count();
        assert!(
            (900..1_100).contains(&refunds),
            "refund drawn {refunds} of 4000"
        );
    }

    #[test]
    fn a_no_op_weight_is_how_often_a_persona_does_nothing() {
        let mut policy = sample_policy();
        policy.action_weights = BTreeMap::from([("refund".into(), 1.0), ("no_op".into(), 3.0)]);
        let agent = Agent::new("maker", policy.clone(), 1_000.0);
        let observation = AgentObservation::new(1, 100.0, 0.3, 0.0, 0.0, 1_000.0);
        let mut rng = rand::SeedableRng::seed_from_u64(7);
        let scores = score_actions(
            &policy,
            &[RuntimeAction::Custom("refund".into())],
            &agent,
            &observation,
            &[],
        );

        let idle = (0..4_000)
            .filter(|_| choose(&scores, Vec::new(), &mut rng).chosen == RuntimeAction::NoOp)
            .count();
        assert!((2_850..3_150).contains(&idle), "idle {idle} of 4000");
    }

    #[test]
    fn choose_with_nothing_drawable_is_a_no_op() {
        let mut rng = rand::SeedableRng::seed_from_u64(1);
        let decision = choose(&[score(RuntimeAction::Deposit, 0.0)], Vec::new(), &mut rng);
        assert_eq!(decision.chosen, RuntimeAction::NoOp);
    }

    #[test]
    fn score_actions_zeroes_non_finite_values() {
        let mut policy = sample_policy();
        policy.action_weights.insert("deposit".into(), f64::NAN);
        let agent = Agent::new("agent", policy.clone(), 1_000.0);
        let observation = AgentObservation::new(1, 100.0, 0.3, 0.0, 0.0, 1_000.0);

        let scores = score_actions(&policy, LENDING_RUNTIME_ACTIONS, &agent, &observation, &[]);
        let deposit_score = scores
            .iter()
            .find(|score| score.action == RuntimeAction::Deposit)
            .unwrap();

        assert_eq!(deposit_score.score, 0.0);
    }

    #[test]
    fn small_weights_keep_their_declared_proportions_and_never_idle_undeclared() {
        let mut policy = sample_policy();
        policy.action_weights =
            BTreeMap::from([("refund".into(), 0.001), ("contribute".into(), 0.009)]);
        let agent = Agent::new("agent", policy.clone(), 1_000.0);
        let observation = AgentObservation::new(1, 1.0, 0.3, 0.0, 0.0, 1_000.0);
        let actions = [
            RuntimeAction::Custom("refund".into()),
            RuntimeAction::Custom("contribute".into()),
        ];
        let mut rng = rand::SeedableRng::seed_from_u64(5);
        let (mut refunds, mut idles) = (0, 0);
        for _ in 0..10_000 {
            let scores = score_actions(&policy, &actions, &agent, &observation, &[]);
            match choose(&scores, Vec::new(), &mut rng).chosen {
                RuntimeAction::Custom(name) if name == "refund" => refunds += 1,
                RuntimeAction::NoOp => idles += 1,
                _ => {}
            }
        }
        assert_eq!(idles, 0, "no_op was never declared");
        assert!(
            (800..1_200).contains(&refunds),
            "refund drawn {refunds} of 10000, declared 10%"
        );
    }

    #[test]
    fn tied_reactions_are_shared_across_seeds() {
        let tied = vec![
            ActionScore {
                action: RuntimeAction::Custom("refund".into()),
                score: 2.0,
                amount: 1.0,
                triggered: true,
            },
            ActionScore {
                action: RuntimeAction::Custom("contribute".into()),
                score: 2.0,
                amount: 1.0,
                triggered: true,
            },
        ];
        let mut refunds = 0;
        for seed in 0..200 {
            let mut rng = rand::SeedableRng::seed_from_u64(seed);
            if choose(&tied, Vec::new(), &mut rng).chosen == RuntimeAction::Custom("refund".into())
            {
                refunds += 1;
            }
        }
        assert!(
            (60..140).contains(&refunds),
            "refund won {refunds} of 200 ties"
        );
    }

    #[test]
    fn a_trigger_response_names_one_action_exactly() {
        let refund = RuntimeAction::Custom("refund".into());
        let refund_offer = RuntimeAction::Custom("refund_offer".into());
        assert!(response_matches_action("refund_offer", &refund_offer));
        assert!(!response_matches_action("refund_offer", &refund));
        assert!(!response_matches_action(
            "deposit_more",
            &RuntimeAction::Deposit
        ));
        assert!(response_matches_action("deposit", &RuntimeAction::Deposit));
    }

    #[test]
    fn trigger_bonus_only_applies_to_matching_actions() {
        let policy = sample_policy();
        let mut agent = Agent::new("agent", policy.clone(), 1_000.0);
        agent.open_position(500.0, 200.0, 1.0);
        let observation = AgentObservation::new(1, 1.0, 0.3, 0.0, 0.0, 1_000.0);
        let fired_triggers = vec![FiredTrigger {
            response: "panic_exit".into(),
            severity: 9,
            cooldown_ticks: 3,
            condition_label: "price_drop_percent".into(),
            score_boost: 0.9,
        }];

        let scores = score_actions(
            &policy,
            LENDING_RUNTIME_ACTIONS,
            &agent,
            &observation,
            &fired_triggers,
        );
        let deposit_score = scores
            .iter()
            .find(|score| score.action == RuntimeAction::Deposit)
            .unwrap()
            .score;
        let withdraw_score = scores
            .iter()
            .find(|score| score.action == RuntimeAction::Withdraw)
            .unwrap()
            .score;
        let repay_score = scores
            .iter()
            .find(|score| score.action == RuntimeAction::Repay)
            .unwrap()
            .score;

        assert!(withdraw_score > deposit_score);
        assert!(repay_score > deposit_score);
    }

    #[test]
    fn choose_takes_the_trigger_response_outright() {
        let policy = sample_policy();
        let mut agent = Agent::new("agent", policy.clone(), 1_000.0);
        agent.open_position(500.0, 200.0, 1.0);
        let observation = AgentObservation::new(1, 1.0, 0.3, 0.0, 0.0, 1_000.0);
        let fired_triggers = vec![FiredTrigger {
            response: "panic_exit".into(),
            severity: 10,
            cooldown_ticks: 3,
            condition_label: "price_drop_percent".into(),
            score_boost: 1.0,
        }];
        let mut rng = rand::SeedableRng::seed_from_u64(11);

        for _ in 0..100 {
            let scores = score_actions(
                &policy,
                LENDING_RUNTIME_ACTIONS,
                &agent,
                &observation,
                &fired_triggers,
            );
            let decision = choose(&scores, fired_triggers.clone(), &mut rng);
            assert_eq!(decision.chosen, RuntimeAction::Repay);
        }
    }
}
