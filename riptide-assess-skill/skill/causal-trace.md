# Causal Trace

Every Breach carries a Causal Trace: a short account, written by the agent from
the replay log, of how the failure unfolded, citing specific ticks and
transactions. Its job is to explain *why* the invariant fired, so a reader does
not have to read hundreds of ticks of logs. It retells one seed; it never
judges the program.

A Breach is simulation evidence: "invariant `<name>` fired at seed `<hex>`,
coordinate X". Word it that way in the trace, the `## Breaches` section and
the delivery, never as a vulnerability or a bug.

Write one trace per Breach, after the Firing Check and the last run, as part
of the Report stage. It goes in the Breach's `causal_trace` field of the
Assessment Context and, verbatim, under `## Breaches` in `assessment.md`
(see [report.md](./report.md)).

## Inputs

- The replay log for the Breach's seed:

  ```bash
  riptide sim debug .riptide/sim --seed <hex> [--at <axis>=<value> ...] [--flows <n>] --json
  ```

  In a sweep, pass one `--at` per swept axis with the iteration's
  `parameters`; `sim debug` refuses a swept sim without them
  (`sim_debug_coordinate_required`). Pass the run's `--flows` too (the
  `flows_per_iteration` in `guided-sim-run.json`) when it is above 1: without
  it the replay stops after the first flow, before most Breaches happen. The
  replay commands `sim run` prints already carry it. `data.status` is `breached` when the
  replay fired an invariant, and `data.invariant_fires` and `data.metrics`
  hold what it recorded: confirm the Breach's invariant is among the fires
  before tracing it. `data.ticks` groups the transactions by the tick they ran
  in: `phase: "flow"` entries carry the flow step index as `tick` (cite it as
  `T<tick>`) and the flow's name; `init` is the setup before the first step,
  `between` the services after step `tick`, and `end` the end-of-run checks.
  Each transaction carries the `actor` it was sent as and, when refused, the
  `error_name` that refused it; a flow tick carries `metrics_after`, the
  metrics recorded by its end, so state recorded in `guided_flow` shows what
  each step changed.
  Cite setup and end-of-run transactions by those names, not by a tick number. A sim
  whose one flow runs the whole lifecycle puts every transaction on `T0`;
  cite those by their order within it ("`T0`, the fourth transaction:
  `deposit_liquidity`"). This reruns one iteration with verbose labelled
  transaction logging, returned as
  `data.log`. The Breach's replay command in the Assessment is the same
  replay run by the pinned Engine, with the Assessment Context's
  `engine_version`:

  ```bash
  npx --yes @riptidesim/cli@<engine_version> sim debug .riptide/sim --seed <hex> [--at <axis>=<value> ...] [--flows <n>]
  ```
- The run's `guided-sim-run.json` (flow table, labelled transaction outcomes,
  retained failing seed, failure reason) and the review output for the run.
- The adapter and `.riptide/sim/src/invariants.rs`, for the invariant's
  declared name, observation and threshold.

These are agreed facts. The trace must not contradict them.

## Shape

Keep each trace to a few short parts:

1. **Frame** — one or two sentences: the invariant (by its exact declared
   name), the seed, the swept coordinate, and the one-sentence claim the trace
   lands ("bad debt appears at tick 10 because the oracle drop passed the
   liquidator's headroom").
2. **Mechanism** — one to three paragraphs, each opening with the mechanism
   name in bold ("**The liquidation cascade.**"). Each paragraph cites at
   least one tick, one transaction label or count, and one recorded metric,
   and wires them to the claim. When a metric is zero, say why.
3. **Timeline** — at most eight to twelve bullets, each starting `**T<n>**` or
   `**T<start>–T<end>**`, for the ticks that matter: the first occurrence of
   an action, a price or reserve crossing a round threshold, a
   failed-transaction cluster, the first invariant firing, and the first and
   last ticks. The gate rejects a trace that cites no tick, or that names no
   exercised instruction's transaction. State
   action → outcome shapes ("5 `liquidate` succeed, 10 fail"), not raw events.
4. **Close** — one sentence restating the claim for this seed and coordinate,
   and one naming the next useful experiment (a narrower axis, another persona
   mix, a longer run).

## Evidence rules

1. **Every number must be traceable** to the replay log, the run artifacts or
   the adapter, or be an obvious computation from them ("5 whales × 720
   shortfall = 3 600 bad debt"). Drop any number you cannot cite.
2. **Name agents by persona label** when plural ("the five whales") and by
   persona label plus agent ID when singular ("whale agent-001").
3. **Invariant names come from the run.** Cite `no_bad_debt` as
   `no_bad_debt`, never as a paraphrase.
4. **No claims outside the run.** No mainnet or historical context the run
   does not stand on, and no "this proves the program is broken or safe". The
   trace describes one seed at one coordinate; the reader draws the conclusion.
5. **Mechanism, not metrics.** Pair every number with a why. Do not restate
   the Engine Output's tables in prose.
6. **Flat register.** No "impressive", "comprehensive", "demonstrates",
   "showcases", and no rerun instructions beyond the replay command.

## Cold-read gate

Before writing a trace into the Assessment Context, reread it as if you had no
prior context for the run:

1. Do tick numbers appear in the mechanism paragraphs, not only the timeline?
2. Does it name the mechanism that produced the numbers, or only restate them?
3. Could a non-technical reader say in one sentence what happened?
4. Could the same text describe a different seed or program and stay
   coherent? If so, it is reading this file, not the run.
5. Is there any claim a reader could challenge with "how do you know"? Cite
   the tick or drop the claim.

Revise once if any answer is wrong. If the second draft still fails, cut the
trace down to the Frame and the Timeline, keeping only claims with a cited
tick, rather than shipping a restatement of the numbers. A Breach never ships
without a Causal Trace: the gate rejects it.
