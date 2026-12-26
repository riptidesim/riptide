# Example: one changed line, two Assessments compared

The lending pool example (`programs/lending_pool` in the Riptide repo) pays a
liquidator a 5% bonus. This change doubles it without touching the config that
says 5%:

```diff
 let seized_value = (repaid as u128)
-    .checked_mul(BPS_DENOMINATOR + pool_state.liquidation_bonus_bps as u128)
+    .checked_mul(BPS_DENOMINATOR + 2 * pool_state.liquidation_bonus_bps as u128)
```

The program was rebuilt and the same simulation run again: the same prices,
seeds and flows. Assessment 001 is the original and 002 the changed program.

```bash
npx --yes @riptidesim/cli@<Version Pin> delta .riptide/assessments/001 .riptide/assessments/002 \
  --fail-on-added-breach --html .riptide/assessments/002/delta.html --json
```

It exits 3 with `delta_breach_added`:

> 1 added since .riptide/assessments/001: no_bad_debt at 75 (held, then broke in 4 of 4 runs)

`data.program_changed` is `true` and `data.simulation_changed` is `false`, so
the move comes from the program. The page shows each invariant at each price:

| Invariant | 100 | 95 | 90 | 85 | 75 | 65 | 50 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `debt_below_max_borrow` | held | held | still breaks | still breaks | still breaks | still breaks | still breaks |
| `no_bad_debt` | held | held | held | held | **added** | still breaks | still breaks |
| `debt_below_collateral` | held | held | held | held | held | still breaks | still breaks |

The figures say why. Dan repays Ben's 70,000,000 at price 75, where Ben's
collateral is worth 75,000,000. With a 5% bonus Dan is owed 73,500,000 and the
collateral covers it. With 10% he is owed 77,000,000, so the pool is left
2,000,000 short: `cell[oracle_price=75].bad_debt.p50` moved from 0 to 2,000,000.

What to tell the developer:

- Lead with the added Breach, its price and its replay command: "Bad debt now
  starts at 75. Before the change it started at 65."
- Then what did not change: the other nine results that break broke before too.
- Do not call the change safe at 100 to 85 beyond what was tested. The bonus
  first goes unpaid at some price between 85 and 75, which this sweep does not
  test; a rerun with values between them finds it.
