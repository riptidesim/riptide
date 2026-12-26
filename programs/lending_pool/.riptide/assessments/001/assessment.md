# lending_pool Assessment

## Scope Declaration

Depth: Default.

- **Assumption:** the target is this program, lending_pool, in the lending family.
  **Reason:** it holds deposits, debts, an oracle price and a liquidation rule.
  **Override:** `/riptide-assess programs/<other program>`
- **Assumption:** the risk to test is a fall in the collateral price after the loans are open, swept as oracle_price from 100 to 50.
  **Reason:** a price fall that outruns liquidation is the usual worst case for a lending pool.
  **Override:** `/riptide-assess focus on interest or withdrawals`
- **Assumption:** the pool runs with a 75% loan-to-value cap, an 80% liquidation threshold and a 5% bonus, and Ben and Carla borrow 70%.
  **Reason:** the repo's own lending-pool recipe uses these values; the program has no defaults.
  **Override:** `/riptide-assess use a 60% loan-to-value cap`
- **Assumption:** the lending checks follow Ben, and the liquidator can only reach Ben.
  **Reason:** the checks read one position, and one liquidation per run keeps cause and effect clear.
  **Override:** `/riptide-assess liquidate Carla too`
- **Assumption:** nobody acts in the first step after the price moves, and then the liquidator offers to repay the whole debt each step.
  **Reason:** it shows what the price fall does before anyone reacts, then what a full liquidation recovers.
  **Override:** `/riptide-assess let the liquidator react first`
- **Assumption:** debt is in the same units as collateral times price.
  **Reason:** health_factor_bps in src/state.rs compares them directly.
  **Override:** `/riptide-assess debt uses other units`

## Coverage

8 of 9 instructions and 2 of 2 actors, over seven prices with four seeds each.

- **Exercised:** `borrow`, `deposit`, `initialize_oracle`, `initialize_pool`, `liquidate`, `repay`, `set_oracle_price`, `withdraw`. The three setup instructions ran once per run.
- **Not exercised:** `donate`.
- **Actors exercised:** `borrower` (Ana, Ben and Carla), `liquidator` (Dan).

Every refused transaction is the program working as designed:

| Refused | Why |
| --- | --- |
| `liquidate`, `PositionHealthy` (228) | At 100, 95 and 90 Ben's debt is under the 80% threshold. |
| `liquidate`, `PositionLiquidated` (288) | Dan tries again after Ben's position is closed. |
| `borrow` (234) and `withdraw` (56), `InsufficientCollateral` | The action would put the position over the 75% limit, or take out more than it holds. |
| `borrow` (123), `deposit` (90) and `withdraw` (45), `PositionLiquidated` | Ben acts after his position is closed. |

## Gaps

- **donate:** it removes a position's collateral with no health check, so it can break the lending checks at any price; it was left out so the price is the only cause.
  **Unblock:** `/riptide-assess focus on donate`.
- **partial liquidation:** the liquidator always offers more than the debt. In src/processor.rs a repayment that leaves the position below the threshold still marks it liquidated, which blocks every later liquidation of it while the rest is owed and bad_debt stays at 0.
  **Unblock:** `/riptide-assess focus on partial liquidation`.
- **liquidation of Carla's position:** the liquidator is bound to Ben's position, so the bad debt recorded here is Ben's alone.
  **Unblock:** `/riptide-assess liquidate Carla too`.
- **token transfers:** the program moves no tokens: deposits and debts are numbers on its accounts, so nothing here tests token handling.
  **Unblock:** add token vaults to the program, then rerun /riptide-assess.

## Invariants

| Invariant | Provenance | Firing Check | Outcome |
| --- | --- | --- | --- |
| `debt_below_max_borrow` | Floor Invariant | fired | breached at 90, 85, 75, 65 and 50 |
| `debt_below_collateral` | Floor Invariant | fired | breached at 65 and 50 |
| `no_bad_debt` | agent-authored | fired | breached at 65 and 50 |

None fired at 100 or 95. Each one is checked after every step.

## Breaches

Each is simulation evidence for one seed at one price.

### `debt_below_max_borrow` at seed `5252525252525252525252525252525252525252525252525a52525252525252`, `oracle_price` 90

```bash
npx --yes @riptidesim/cli@0.13.0 sim debug .riptide/sim --seed 5252525252525252525252525252525252525252525252525a52525252525252 --at oracle_price=90 --flows 20
```

`debt_below_max_borrow` fired at price 90 on **T0**, because the price fall lowered Ben's borrowing limit below the debt he already had.

**The limit moves with the price.** Ben deposited 1,000,000 units and borrowed 70,000,000 at price 100, when his limit was 75,000,000. At 90 the same collateral allows 1,000,000 × 90 × 75% = 67,500,000. Nobody had acted yet on **T0**. Dan's `liquidate` was refused with `PositionHealthy` on every step from **T1** to **T19**, because liquidation starts only when the debt passes 80% of the collateral's value, 72,000,000 here. Ben's own `deposit` calls raised his collateral to 1,007,000 by **T19**, a limit of 67,972,500 against a debt of 69,999,000, so the check was still broken at the end.

- **T0**: price 90, limit 67,500,000, debt 70,000,000; the check fires.
- **T1**: first `liquidate`, refused with `PositionHealthy`.
- **T1–T19**: 19 `liquidate` refused; Ben's collateral rises by 7,000 and his debt falls by 1,000.
- **T19**: `bad_debt` is 0, since no liquidation happened.

At this seed and price Ben is over his borrowing limit and too healthy to liquidate. Next: prices between 95 and 90, where the limit is crossed.

### `debt_below_collateral` at seed `5252525252525252525252525252525252525252525252524652525252525252`, `oracle_price` 65

```bash
npx --yes @riptidesim/cli@0.13.0 sim debug .riptide/sim --seed 5252525252525252525252525252525252525252525252524652525252525252 --at oracle_price=65 --flows 20
```

`debt_below_collateral` fired at price 65 on **T0**, because the price fell below what Ben had borrowed per unit of collateral.

**The debt outgrows the collateral.** Ben owed 70,000,000 against 1,000,000 units, or 70 per unit. At 65 the collateral is worth 65,000,000, which is 5,000,000 short, before anyone acted. On **T1** Dan's `liquidate` succeeded and closed the position: `ben_debt` and `ben_collateral` both went to 0, so the check holds from **T1** on. The shortfall did not disappear; it moved to the pool, as the `no_bad_debt` Breach shows.

- **T0**: price 65, collateral worth 65,000,000, debt 70,000,000; the check fires.
- **T1**: one `repay` of 1,000 by Ben, then `liquidate` takes all his collateral; the check holds again.
- **T2–T19**: 18 `liquidate` refused with `PositionLiquidated`.

At this seed and price the collateral no longer covers the debt before the liquidator can act. Next: prices between 75 and 65, where the line at 70 lies.

### `no_bad_debt` at seed `5252525252525252525252525252525252525252525252524652525252525252`, `oracle_price` 65

```bash
npx --yes @riptidesim/cli@0.13.0 sim debug .riptide/sim --seed 5252525252525252525252525252525252525252525252524652525252525252 --at oracle_price=65 --flows 20
```

`no_bad_debt` fired at price 65 on **T1**, because Ben's collateral could not cover his debt and the liquidator's bonus.

**The liquidation comes up short.** On **T1** Ben's `repay` cut his debt to 69,999,000. Dan's `liquidate` then repaid all of it, which entitles him to 5% more in collateral: 73,498,950. Ben's 1,000,000 units were worth 65,000,000, so Dan took all of them and the program recorded the missing 8,498,950 as `bad_debt`. Of that, 4,999,000 is debt above the collateral's value and 3,499,950 is the bonus.

- **T0**: debt 70,000,000 against 65,000,000 of collateral; nobody acts.
- **T1**: `repay` succeeds, then `liquidate` succeeds; `bad_debt` goes from 0 to 8,498,950 and the check fires.
- **T2–T19**: 18 `liquidate` refused with `PositionLiquidated`; `bad_debt` stays at 8,498,950.

At this seed and price a full liquidation leaves the pool short. Next: prices between 75 and 65, where the bonus is no longer covered (73.50 when Ben has repaid nothing).

## Engine Output

Assessment digest: ced2a356e47d235a928aff9ce0f02b1d8229fc2ec1116f66fcda36a0fccfb47e

# Protocol assessment — lending_pool

This report records simulation evidence. It is not audit signoff, complete protocol safety, formal verification, mainnet monitoring, or certification.

## Executive summary

- **Protocol:** lending_pool
- **Verdict:** needs_campaign_tuning
- **Headline claim:** Of the prices tested, Ben's 70% loan stays within the pool's limits at 100 and 95. It is over the borrowing limit at 90, is liquidated without loss at 85 and 75, and leaves the pool with bad debt at 65 and 50.
- **Main finding:** Invariant failures rise with `oracle_price`
- **Main limit:** Flows, parameters, and seeds outside this campaign's declared region are not assessed.

Short summary:

Evidence source: a guided-simulation parameter sweep converted into campaign-cartography artifacts via `riptide sim surface`. The failure rates and gradient are real guided-sim execution over the declared, fixed-seed swept region.

lending_pool was assessed over a guided-simulation sweep `oracle_price sweep` (lending.v1), rendered as cartography artifacts: 28 of 28 swept iteration(s) completed under the fixed:5252525252525252525252525252525252525252525252525252525252525252 seed policy, sweeping `oracle_price`.

Verdict — needs campaign tuning: An invariant fired in 71.4286% of completed runs; a bounded region stayed under the 5% threshold, so tune parameters into it before sending.

A declared invariant fired in 71.4286% of completed runs, and `oracle_price` moved the failure rate most across the swept region. The declared invariant held while `oracle_price` stayed in {100, 95} and fired outside that observed region. This bounds the protocol's observed resilience to `oracle_price` under the tested configuration: a safe region observed at or under the 5% failure-rate threshold within the declared, fixed-seed swept region — an observed boundary, not a parameter to set.

This assessment records simulation evidence observed within the campaign's declared, fixed-seed parameter region and run budget. It is evidence over that region only — not audit signoff, formal verification, complete protocol safety, or a prediction of mainnet behavior.

## Scope

### In scope

- scenario family `guided_sim_sweep`
- guided-sim flow `borrow`
- guided-sim flow `deposit`
- guided-sim flow `genesis lever[ben]`
- guided-sim flow `genesis lever[carla]`
- guided-sim flow `genesis open`
- guided-sim flow `genesis price`
- guided-sim flow `genesis seed[ana]`
- guided-sim flow `genesis seed[ben]`
- guided-sim flow `genesis seed[carla]`
- guided-sim flow `genesis seed[dan]`
- guided-sim flow `genesis shock`
- guided-sim flow `liquidate`
- guided-sim flow `repay`
- guided-sim flow `withdraw`
- parameter axis `oracle_price` (discrete(100|95|90|85|75|65|50))
- risk objective `How far the collateral price can fall before Ben's 70% loan breaks the pool's limits, with one liquidator acting and donate left out.` over the fixed:5252525252525252525252525252525252525252525252525252525252525252 seed policy

Instructions a successful transaction sent: `borrow`, `deposit`, `initialize_oracle`, `initialize_pool`, `liquidate`, `repay`, `set_oracle_price`, `withdraw`.

Actors a successful transaction was sent as: `borrower`, `liquidator`.

Transactions the program refused that the sim did not declare as expected. Each is the program working as designed or a defect; the Assessment says which. A refusal by an account check happened before the program's logic ran: the account was not in the state the instruction requires, so it says something about the setup or the order of actions, not about the program's economics:

| Instruction | Refused with | Refused by | Account | Count | Sent as |
| --- | --- | --- | --- | --- | --- |
| `liquidate` | `PositionLiquidated` | Anchor | — | 288 | `liquidator` |
| `borrow` | `InsufficientCollateral` | Anchor | — | 234 | `borrower` |
| `liquidate` | `PositionHealthy` | Anchor | — | 228 | `liquidator` |
| `borrow` | `PositionLiquidated` | Anchor | — | 123 | `borrower` |
| `deposit` | `PositionLiquidated` | Anchor | — | 90 | `borrower` |
| `withdraw` | `InsufficientCollateral` | Anchor | — | 56 | `borrower` |
| `withdraw` | `PositionLiquidated` | Anchor | — | 45 | `borrower` |

Invariants checked after every flow step as well as at the end. A break between flows counts as a failed run even when a later flow repaired it:

| Invariant | Runs checked | Broke in | First broke after step | Recovered by the last step | Never checkable |
| --- | --- | --- | --- | --- | --- |
| `debt_below_collateral` | 28 | 8 | 0 | 8 | 0 |
| `debt_below_max_borrow` | 28 | 20 | 0 | 16 | 0 |
| `no_bad_debt` | 28 | 8 | 1 | 0 | 0 |

### Out of scope

- Mainnet behavior, historical replay, and live monitoring.
- Audit signoff, formal verification, and complete protocol safety.
- Flows, parameters, and seeds outside this campaign's declared region.
- Guided-sim boundary: oracle_price is set once, after the borrowers have borrowed at 100, and stays there
- Guided-sim boundary: nobody acts in the first step after the price moves; from the next one the liquidator offers to repay Ben's whole debt each step
- Guided-sim boundary: one loan size and one pool configuration are tested: a 70% loan, a 75% loan-to-value cap, an 80% liquidation threshold and a 5% liquidation bonus

### Claim boundary

This assessment records simulation evidence observed within the campaign's declared, fixed-seed parameter region and run budget. It is evidence over that region only — not audit signoff, formal verification, complete protocol safety, or a prediction of mainnet behavior.

## Risk Plan

- **Protocol class:** over-collateralized lending
- **Target claim:** Of the prices tested, Ben's 70% loan stays within the pool's limits at 100 and 95. It is over the borrowing limit at 90, is liquidated without loss at 85 and 75, and leaves the pool with bad debt at 65 and 50.
- **Evidence profile:** guided-sim sweep
- **P0 flows:** deposit; borrow; liquidate
- **P1 flows:** repay; withdraw
- **Expected failure modes:** the price falls far enough that Ben's collateral cannot cover his debt plus the 5% liquidation bonus, so the pool records bad debt
- **Guided-sim boundaries:** oracle_price is set once, after the borrowers have borrowed at 100, and stays there; nobody acts in the first step after the price moves; from the next one the liquidator offers to repay Ben's whole debt each step; one loan size and one pool configuration are tested: a 70% loan, a 75% loan-to-value cap, an 80% liquidation threshold and a 5% liquidation bonus
- **Known coverage limits:** donate, partial liquidation and liquidation of Carla's position are not exercised; the program moves no tokens: deposits and debts are numbers on its accounts

## Coverage & Limits

This is the negative-space map for the assessment: what Riptide probed, where risk signals concentrated, where the campaign produced no signal, and which declared flows were blocked, out of scope, or not assessed. Flat or zero-failure entries mean no signal in this campaign, not safety.

### Probed surface

Riptide probed the `How far the collateral price can fall before Ben's 70% loan breaks the pool's limits, with one liquidator acting and donate left out.` surface with 28 completed run(s) under the fixed:5252525252525252525252525252525252525252525252525252525252525252 seed policy; 20 run(s) fired a declared invariant (71.4%).

| Axis | Range | Granularity | Populated bins | Runs | Failed runs | Failure rate |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| oracle_price | {100, 95, 90, 85, 75, 65, 50} | value, 7 bin(s), min cell run count 2 | 7/7 | 28 | 20 | 71.4% |

### Hot regions

| Region | Runs or dispatches | Observed signal | Notes |
| --- | ---: | --- | --- |
| oracle_price=90 | 4 | 4 failed run(s), 100.0% failure rate | populated cell |
| oracle_price=85 | 4 | 4 failed run(s), 100.0% failure rate | populated cell |
| oracle_price=75 | 4 | 4 failed run(s), 100.0% failure rate | populated cell |
| oracle_price=65 | 4 | 4 failed run(s), 100.0% failure rate | populated cell |
| oracle_price=50 | 4 | 4 failed run(s), 100.0% failure rate | populated cell |

### Flat and no-signal regions

These entries are negative space. They record no signal in this campaign, not safety; use them as targets for additional scenarios, manual review, or prover work when the claim matters.

| Region | Signal type | Runs or dispatches | Observed signal | Interpretation |
| --- | --- | ---: | --- | --- |
| zero-failure cell oracle_price=100 | invariant_failure | 4 | 0 failed run(s), 0.0% failure rate | no signal in this campaign; not safety |
| zero-failure cell oracle_price=95 | invariant_failure | 4 | 0 failed run(s), 0.0% failure rate | no signal in this campaign; not safety |

### Blocked or out of scope

Primary limit: Flows, parameters, and seeds outside this campaign's declared region are not assessed.

No blocked, out-of-scope, or not-assessed flow is recorded in the coverage statement.

## Coverage Matrix

Status values: `covered`, `covered by guided sim`, `blocked`, `out of scope`, `not assessed`.

| Priority | Flow | Status | Evidence tier | Commands | Artifacts | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| P0 | Price crash against a 70% loan | covered by guided sim | guided sim | `npx --yes @riptidesim/cli@0.13.0 sim run .riptide/sim --flows 20 --out .riptide/sim/artifacts/price-crash --json`; `npx --yes @riptidesim/cli@0.13.0 sim surface .riptide/sim/artifacts/price-crash --sim .riptide/sim --json` | .riptide/sim/artifacts/price-crash/guided-sim-run.json | Seven prices with four seeds each. The positive control is price 100. |

## Risk Surface

This surface reports invariant-failure rates and metric percentiles observed within this campaign's declared, fixed-seed parameter region and run budget. It is evidence over that region only, not a proof of protocol safety or a prediction of mainnet behavior.

### Parameter sensitivity

Method: Per-axis marginal invariant-failure-rate spread: for each axis, the failure rate is computed per bin by marginalizing over the other axes (failed runs / runs in that bin), and the spread is max − min across that axis's populated bins. Axes are ranked by spread descending, ties broken by axis name ascending. The monotonic note compares consecutive populated bins by increasing bin index. The elasticity note is the signed average failure-rate change per bin step from the first to the last populated bin: (rate_last − rate_first) / (index_last − index_first); positive means risk rises with the axis.

| Rank | Parameter | Failure-rate spread | Min bin | Max bin | Trend | Elasticity / bin step |
|---:|---|---:|---:|---:|---|---:|
| 1 | oracle_price | 100.0% | 0.0% | 100.0% | increasing | +16.7% |

### Failure-rate heatmap

Legend: `░` 0–25%  `▒` 25–50%  `▓` 50–75%  `█` 75–100%  `·` no runs

Axis: `oracle_price` (most sensitive).

| oracle_price | Failure rate | Runs |
|---|---|---:|
| 100 | ░ 0.0% | 4 |
| 95 | ░ 0.0% | 4 |
| 90 | █ 100.0% | 4 |
| 85 | █ 100.0% | 4 |
| 75 | █ 100.0% | 4 |
| 65 | █ 100.0% | 4 |
| 50 | █ 100.0% | 4 |

### Safe region (failure rate ≤ 5.0%)

The safe region is a single representable region whose populated cells stayed at or under the 5% failure-rate threshold within this declared, fixed-seed parameter region; on market- and adversary-controlled axes it is the conditions the evidence held under, not a bound to keep.

Held only under these market conditions; the market sets them, so they bound where this evidence applies, not a setting to keep:

- **oracle_price:** `100`, `95`

Worst-case in-region failure rate: 0.0%.

## Simulations run

### Guided sims

| Objective | Command | Result | Retained evidence | Hashes | Notes |
| --- | --- | --- | --- | --- | --- |
| How far the collateral price can fall before Ben's 70% loan breaks the pool's limits, with one liquidator acting and donate left out. | `riptide sim run (sweep) -> riptide sim surface -> riptide assess` | 20 of 28 runs fired an invariant | programs/lending_pool/.riptide/retention-manifest.json | campaign-digest bd9166b41def35682d4fd037eedeb0eefe373824ebb801770c1c6c153602e6b9; risk-surface.json sha256 c681a0b89f905d5c621cf1a7b82caffab15627628b45285e23310aa769bce5ad | Failure rate 71.4286% over the declared fixed:5252525252525252525252525252525252525252525252525252525252525252 region. |

## Findings

Reproducible issues or risk signals observed in the declared simulations.

### Finding 1: Invariant failures rise with `oracle_price`

- **Severity or priority:** P0
- **Affected flow:** parameter axis `oracle_price`
- **Evidence tier:** guided-sim sweep
- **Reproduction command:**

  ```bash
  npx --yes @riptidesim/cli@0.13.0 sim run .riptide/sim --flows 20 --out .riptide/sim/artifacts/price-crash --json
  ```
- **Artifacts:** programs/lending_pool/.riptide/risk-surface.json
- **Hashes:** risk-surface.json sha256 c681a0b89f905d5c621cf1a7b82caffab15627628b45285e23310aa769bce5ad; campaign-digest bd9166b41def35682d4fd037eedeb0eefe373824ebb801770c1c6c153602e6b9
- **Observed result:** 20 of 28 completed run(s) (71.4286%) fired a declared invariant; the worst surface cell reached a 100% invariant-failure rate.
- **Why it matters:** Failures cluster in part of the declared parameter region rather than spreading uniformly, so a bounded parameter recommendation is more actionable than a single region-wide verdict.
- **Recommended fix or review:** The declared invariant held while `oracle_price` stayed in {100, 95} and fired outside that observed region. This bounds the protocol's observed resilience to `oracle_price` under the tested configuration: a safe region observed at or under the 5% failure-rate threshold within the declared, fixed-seed swept region — an observed boundary, not a parameter to set.

## Non-Findings

Tested claims where no declared invariant fired under the listed inputs. A non-finding is not proof that the protocol is safe.

| Flow | Evidence | Statement | Limit |
| --- | --- | --- | --- |
| region the market did not push into (`oracle_price` in {100, 95}) | risk-surface.json sha256 c681a0b89f905d5c621cf1a7b82caffab15627628b45285e23310aa769bce5ad | No declared invariant fired while the market-controlled values stayed inside this region; the market chooses them. | Holds only within `oracle_price` in {100, 95} at or under the 5% failure-rate threshold; cells outside it are covered by the finding above. |

## Blocked and out-of-scope surfaces

No blocked, out-of-scope, or not-assessed flows are recorded in the coverage matrix.

## Reproduction Commands

Run these commands from the repository root at the assessed checkout.

```bash
npx --yes @riptidesim/cli@0.13.0 sim run .riptide/sim --flows 20 --out .riptide/sim/artifacts/price-crash --json
npx --yes @riptidesim/cli@0.13.0 sim surface .riptide/sim/artifacts/price-crash --sim .riptide/sim --json
npx --yes @riptidesim/cli@0.13.0 assess .riptide --json --input .riptide/assessment-input.json --out .riptide/rerun
```

Expected artifacts:

| Artifact | Hash or result |
| --- | --- |
| programs/lending_pool/.riptide/campaign-summary.json | 554ab108d6ed0522db03ab84ebaeae9709c9e611f18340820ea3552f03f6f7ea |
| programs/lending_pool/.riptide/risk-surface.json | c681a0b89f905d5c621cf1a7b82caffab15627628b45285e23310aa769bce5ad |
| programs/lending_pool/.riptide/retention-manifest.json | not emitted |

Canonical hashes:

- **Campaign digest:** `bd9166b41def35682d4fd037eedeb0eefe373824ebb801770c1c6c153602e6b9`
- **Surface digest:** `8b0ce014b539fddf5e6bead9a802beb4c7c6f44aa00359d20e3f5111ff4baf14`
- **`risk-surface.json` sha256:** `c681a0b89f905d5c621cf1a7b82caffab15627628b45285e23310aa769bce5ad`

## Execution Honesty

- **Status:** `pass`
- **Surface hash:** `c681a0b89f905d5c621cf1a7b82caffab15627628b45285e23310aa769bce5ad`

| Gate | Status | Detail |
| --- | --- | --- |
| positive_control | pass | positive control oracle_price=100 passed across 4 iteration(s). |
| lifecycle_executed | pass | all 3 declared lifecycle flow(s) executed on-chain. |
| sweep_read | pass | the sim read the swept `oracle_price` in its runs. |
| step_checks_judged | pass | 3 invariant(s) checked after every flow step were judged at a step in some run. |
| personas_acted | pass | the adapter's persona(s) `borrower`, `liquidator` had turns to act during the runs. |
| determinism | pass | risk-surface.json byte-stable (sha256 c681a0b89f905d5c…); assessment.json and assessment.md are checked for byte-stability at emit time. |

## Recommended next work

- The declared invariant held while `oracle_price` stayed in {100, 95} and fired outside that observed region. This bounds the protocol's observed resilience to `oracle_price` under the tested configuration: a safe region observed at or under the 5% failure-rate threshold within the declared, fixed-seed swept region — an observed boundary, not a parameter to set.
- Guided sim needed: oracle_price is set once, after the borrowers have borrowed at 100, and stays there
- Guided sim needed: nobody acts in the first step after the price moves; from the next one the liquidator offers to repay Ben's whole debt each step
- Guided sim needed: one loan size and one pool configuration are tested: a 70% loan, a 75% loan-to-value cap, an 80% liquidation threshold and a 5% liquidation bonus
- Coverage limit to extend: donate, partial liquidation and liquidation of Carla's position are not exercised
- Coverage limit to extend: the program moves no tokens: deposits and debts are numbers on its accounts

## Toolchain

- **Adapter:** guided-sim
- **Campaign class:** lending.v1
- **Seed policy:** fixed:5252525252525252525252525252525252525252525252525252525252525252
- **Environment notes:** Assessment is generated from existing campaign artifacts (ingest-only); it does not run the engine.

## Reviewer checklist

Before forwarding this report, verify each item.

- [ ] The commit SHA is present and matches the assessed checkout.
- [ ] Every headline claim points to a command, artifact, and hash when one was emitted.
- [ ] Every P0 Risk Plan flow appears in the Coverage Matrix.
- [ ] `blocked`, `out of scope`, and `not assessed` rows explain why the flow is not covered.
- [ ] Findings and Non-Findings are separate.
- [ ] Non-Findings use bounded language such as "no declared invariant fired under these inputs."
- [ ] Reproduction Commands are exact and runnable from the repository root.
- [ ] Artifacts are attached or their paths are valid for the reviewer.
- [ ] Hashes are copied exactly from the Riptide output or marked "not emitted."
- [ ] The report says this is simulation evidence, not audit signoff or complete protocol safety.
