import type { ExecutionHonestyReport } from "../sim/honesty-gates.js";
import type { AnyPriceCall, AnyPriceLanded } from "../sim/slippage-limits.js";
import type { JsonValue } from "../state-pack/json.js";

import type { JsonScalar, RetentionLabel } from "./schema.js";
import type { ValueOutcomes } from "./value-outcomes.js";

/** Transactions of one instruction the program refused with one error. */
export interface GuidedSimSkip {
  instruction: string;
  count: number;
  /** Why, when the runtime recorded it: who skipped, which account was gone, and what it was needed for. */
  reasons?: GuidedSimSkipReason[];
}

/** One reason persona actions of an instruction were skipped, summed over the sweep. */
export interface GuidedSimSkipReason {
  persona: string;
  /** The instruction slot whose account was gone. */
  missing: string;
  /** The slot that could not be derived without it. */
  needed_for: string;
  /** The recipe gave the actor no export or binding for `missing`, rather than it being closed. */
  unassigned?: true;
  count: number;
}

/** A run that broke an invariant and then stopped with an error before its flows finished. */
export interface GuidedSimStoppedRun {
  iteration: number;
  parameters: Record<string, number>;
  /** The invariants it broke. */
  invariants: string[];
  /** The error it stopped with. */
  error: string;
}

/** What the checks after every flow step found for one invariant, across a sweep's completed runs. */
export interface GuidedSimStepCheck {
  invariant: string;
  /** Runs in which it was judged after at least one flow step. */
  runs: number;
  /** Runs in which it broke after some flow step. */
  breached_runs: number;
  /** The flow step it first broke at, over the runs it broke in; null when it never broke. */
  first_breach_step: { min: number; median: number; max: number } | null;
  /**
   * Runs whose first break came right after a service (by its name) rather
   * than a flow; absent when every first break followed a flow.
   */
  first_breach_after_service?: Record<string, number>;
  /** Runs in which it broke and held again by the last step judged. */
  recovered_runs: number;
  /** Runs in which it could not be judged at any step (an account it reads never existed). */
  unjudged_runs: number;
}

export interface GuidedSimRefusal {
  /** The instruction refused, by IDL name (its label when the runtime named none). */
  instruction: string;
  /** The error's name when the runtime could name it, else the raw error. */
  error: string;
  /**
   * What refused it, when the runtime recorded it: `account` (an Anchor account
   * or constraint check, before the program's logic ran), `program` (the
   * program's own error), `framework`, `token` or `runtime`.
   */
  kind?: string;
  /** The account Anchor named as the cause. */
  account?: string;
  count: number;
  /** Who the refused transactions were sent as. */
  actors: string[];
}

export interface CampaignSummaryJson {
  schema_version: "campaign-summary.v1";
  campaign: {
    campaign_id: string;
    campaign_digest: string;
    name: string;
    class: string;
    risk_objective: string;
    run_budget: number;
    requested_runs: number;
    seed_policy: string;
    replay_retention: RetentionLabel[];
    adapter: string;
    output_dir: string;
  };
  artifacts: {
    runs_jsonl: string;
    parameters_csv: string;
    retention_manifest: string;
    markdown_summary: string;
    risk_surface: string;
  };
  totals: {
    requested_runs: number;
    completed_runs: number;
    passed_runs: number;
    invariant_failed_runs: number;
    setup_errors: number;
    skipped_runs: number;
    invariant_failure_rate: number;
  };
  first_failure_ticks: {
    count: number;
    min: number | null;
    median: number | null;
    max: number | null;
    distribution: Record<string, number>;
  };
  scenario_families: Record<string, CampaignScenarioFamilySummary>;
  parameters: Record<string, CampaignParameterSummary>;
  lending: CampaignLendingSummary | null;
  retention: {
    selected: CampaignRetentionSelection[];
    warnings: string[];
  };
  warnings: string[];
  claim_boundary: string;
  /**
   * Additive, optional: the distinct protocol flows a guided-sim sweep
   * exercised (e.g. `open_swap`, `liquidate_position`). Set only by the
   * guided-sim → cartography producer; absent for real `riptide campaign run`
   * summaries, so it never affects existing campaign artifacts. Surfaced in the
   * assessment scope so the report names the real flows under test.
   */
  guided_sim_flows?: string[];
  /**
   * Additive, optional: flow calls per guided-sim iteration, so a Breach's
   * replay runs the same number of flows as the iteration it replays.
   */
  guided_sim_flows_per_iteration?: number;
  /**
   * Additive, optional: the program instructions a successful guided-sim
   * transaction sent, named by the runtime. Absent for runs from before the
   * runtime recorded them.
   */
  guided_sim_instructions?: string[];
  /**
   * Additive, optional: the sim crate the sweep ran, relative to the directory
   * holding this summary (`/`-separated). Absent in summaries written before.
   */
  guided_sim_crate?: string;
  /**
   * Additive, optional: what the run behind this summary was verified to come
   * from: the crate's inputs digest, the run's sha256 and the programs it
   * loaded. Readiness counts the surface only while the crate still matches.
   */
  guided_sim_provenance?: {
    schema_version: string;
    inputs_sha256: string;
    run_sha256: string;
    /** Null when the runtime that ran it did not record the programs it loaded. */
    programs: Array<{ program_id: string; path: string; sha256: string }> | null;
    /** Null when the runtime that ran it did not record the account snapshots it loaded. */
    snapshots: Array<{ path: string; sha256: string }> | null;
    /** The source files the run's binary was compiled from. */
    compiled: Array<{ path: string; sha256: string }> | null;
  };
  /** Additive, optional: the actors a successful guided-sim transaction was sent as. */
  guided_sim_actors?: string[];
  /**
   * Additive, optional: the mapped instructions the sim sends with a slippage
   * limit of 0, by the args that would set one. They accept any price, so a
   * loss that depends on one may be a loss a real caller's limit refuses.
   * What the adapter's actions send, not a transaction flows.rs builds by hand.
   * Empty when there are none; absent when the crate's record does not say.
   */
  guided_sim_any_price?: AnyPriceCall[];
  /**
   * Additive, optional: which of those calls the run landed, and at each value
   * where an invariant broke, which of the runs that broke it landed one.
   * Present with `guided_sim_any_price` when the run names the instructions it
   * sent.
   */
  guided_sim_any_price_landed?: AnyPriceLanded;
  /**
   * Additive, optional: the transactions the program refused that the sim did
   * not declare as expected, grouped by instruction and error. Absent when
   * there were none.
   */
  guided_sim_refusals?: GuidedSimRefusal[];
  /**
   * Additive, optional: persona actions skipped before sending because an
   * account they read was gone, counted by the instruction they would have
   * sent, most frequent first. Absent when none were skipped.
   */
  guided_sim_skips?: GuidedSimSkip[];
  /**
   * Additive, optional: for each invariant declared `check = "every_step"`,
   * what the checks after every flow step found. Absent when none was.
   */
  guided_sim_step_checks?: GuidedSimStepCheck[];
  /**
   * Additive, optional: runs that broke an invariant and then stopped with an
   * error. They count as failures; their metrics are left out because the run
   * did not finish. Absent when there were none.
   */
  guided_sim_stopped_after_breach?: GuidedSimStoppedRun[];
  /**
   * Additive, optional: which invariant broke at which tested value. The
   * surface pools every invariant into one failure rate per cell. Absent when
   * an axis is not a list of values, and in summaries written before.
   */
  guided_sim_value_outcomes?: ValueOutcomes;
  /**
   * Additive, optional: the execution-honesty gate report for a guided-sim
   * sweep (positive control / lifecycle-executed / determinism). Set only by the
   * guided-sim → cartography producer; absent for real `riptide campaign run`
   * summaries, so it never affects existing campaign artifacts. `riptide assess`
   * re-verifies it and blocks emit on a failed gate (guided-sim only).
   */
  execution_honesty?: ExecutionHonestyReport;
}

export interface CampaignScenarioFamilySummary {
  planned_runs: number;
  completed_runs: number;
  passed_runs: number;
  invariant_failed_runs: number;
  setup_errors: number;
  skipped_runs: number;
  first_failure_tick_min: number | null;
  total_bad_debt_max: number | null;
  max_utilization_observed: number | null;
  min_tvl_observed: number | null;
}

export interface CampaignParameterSummary {
  distribution: string;
  unit?: string;
  sampled_count: number;
  min: number | null;
  median: number | null;
  max: number | null;
  values: JsonScalar[];
}

export interface CampaignLendingSummary {
  observations_used: string[];
  completed_runs_with_metrics: number;
  total_bad_debt: {
    min: number | null;
    median: number | null;
    max: number | null;
  };
  total_liquidations: {
    min: number | null;
    median: number | null;
    max: number | null;
  };
  liquidity_stress: {
    min_tvl_observed: number | null;
    max_utilization_observed: number | null;
    min_available_liquidity_observed: number | null;
  };
  liquidation_safety_failures: {
    failed_runs: number;
    invariant_names: string[];
  };
}

export interface CampaignRetentionManifest {
  schema_version: "campaign-retention-manifest.v1";
  campaign_id: string;
  campaign_digest: string;
  campaign_name: string;
  class: string;
  risk_objective: string;
  requested_labels: RetentionLabel[];
  artifacts: {
    risk_surface: string;
  };
  entries: CampaignRetentionEntry[];
  warnings: string[];
}

export type CampaignRetentionEntry =
  | CampaignRetentionSelection
  | CampaignRetentionWarning;

export interface CampaignRetentionSelection {
  label: RetentionLabel;
  status: "selected";
  run_id: string;
  run_index: number;
  scenario_family: string;
  sampled_parameters: Record<string, JsonScalar>;
  reason: string;
  score: number | null;
  tie_breaker: string | null;
  risk_signals: CampaignRetentionRiskSignals;
  rerun_command: string;
  case_digest?: string;
  paths: {
    run_dir: string;
    run_config: string;
    metadata: string;
    case_dir: string;
    case_manifest: string;
    rerun_sh: string;
    simulation_result?: string;
    report?: string;
  };
}

export interface CampaignRetentionRiskSignals {
  status: "pass" | "fail" | "error" | "skipped";
  first_failure_tick: number | null;
  invariant_names: string[];
  semantic_signal_names: string[];
  total_bad_debt: number | null;
  total_liquidations: number | null;
  max_utilization: number | null;
  min_tvl: number | null;
  min_available_liquidity: number | null;
  risk_score: number;
}

export function canonicalRetainedCaseDigestPayload(
  caseRecord: Record<string, JsonValue>
): Record<string, JsonValue> {
  const {
    case_digest: _caseDigest,
    rerun_command: _rerunCommand,
    review_command: _reviewCommand,
    ...canonical
  } = caseRecord;
  return canonical;
}

export interface CampaignRetentionWarning {
  label: RetentionLabel;
  status: "warning";
  warning: string;
}
