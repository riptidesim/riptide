# Reusing a Workspace

When `/riptide-assess` runs in a repo whose `.riptide/` Workspace already
holds an Assessment, the run is a rerun. The agent's earlier authoring work is
kept, the region the previous Assessment declared runs again with the same
seeds, and the new Assessment carries a **Delta** against the previous one.
Nothing in a rerun needs the user.

## Find the previous Assessment

Assessments live side by side in `.riptide/assessments/`, each under its own
zero-padded name in the order they were written: `001`, `002`, `003`. The
previous Assessment is the highest-numbered directory that holds an
`assessment-context.json`. Read its `assessment-context.json` (Depth, family,
Coverage, Gaps, invariants) and the `coverage_statement.probed` block of its
`assessment.json` (swept axes, values, seed policy, run budget): together
they are the region to rerun.

The new Assessment renders into the next name. An Assessment already written
is never overwritten: `riptide assess --out` into a directory that holds an
`assessment-context.json` fails with `assess_out_holds_assessment`, and one
whose name sorts before an existing Assessment fails with
`assess_out_not_latest`.

## The rerun, stage by stage

The stages are the same as a first run (see [SKILL.md](./SKILL.md)); each one
starts from what the Workspace already holds.

1. **Classify and Scope.** Keep the previous family, target and Depth unless
   the Steering Hint overrides them. Carry the previous Scope Declaration
   forward and add an assumption for anything that changed.
2. **Refresh.** Regenerate the builders from the current IDL without
   touching authored flows, then rebuild:

   ```bash
   riptide sim refresh --adapter .riptide/adapters/<program>.toml --dir .riptide/sim --json
   riptide sim lint .riptide/sim --json
   riptide sim run .riptide/sim --iterations 5 --flows 20 --seed 1337 --out .riptide/sim/artifacts/smoke --json
   ```

3. **Repair broken flows.** A flow that no longer compiles or no longer
   lands against the changed program is repaired in place (see
   [repair.md](./repair.md)), not rewritten from scratch. Keep the authored
   adapter, personas, invariants and sweep (see
   [setup.md](./setup.md#reusing-an-existing-workspace)).
4. **Author flows only for new instructions.** Compare the IDL's
   instructions with the previous Coverage (`exercised` and
   `not_exercised`). Only an instruction in neither list is new; author a
   flow for it, or record it as a Gap with its reason and unblock. A Gap the
   previous Assessment recorded is retried with its unblock when the change
   makes that possible.
5. **Rerun the same region.** Leave `[sim.sweep]` (`name`, `values`,
   `seeds_per_value`) as it was, rerun the Firing Check for every invariant,
   then run the full sweep with the same `riptide sim run` options the
   previous Assessment ran (its `--flows` and any `--seed`) and surface it.
   `riptide delta` checks the program, Depth, swept axes, bins, seed policy,
   run budget (a correctness Assessment's iteration count) and `--flows`. A changed region is a new region: it gets no
   Delta, and the Scope Declaration records the change and why.
6. **Report into the next name.** Render the Engine Output into the next
   Assessment directory, write its Assessment Context, then compute the
   Delta:

   ```bash
   riptide assess <guided-sim-root> --json --brief --input .riptide/assessment-input.json --out .riptide/assessments/002
   riptide delta .riptide/assessments/001 .riptide/assessments/002 --json
   ```

## The Delta

The Delta is computed by the Engine, never by the agent. Copy `data.delta`
from `riptide delta` into the new Assessment Context as `"delta"`, verbatim:

- `previous` — the previous Assessment's name (`001`).
- `metric_moves` — every Engine Output figure and invariant outcome that
  moved, each with its `previous` and `current` value.
- `gaps_opened` and `gaps_closed` — Gaps by subject.
- `new_instructions` — instructions the previous Assessment did not know,
  each with whether this run `exercised` it.

Beside the Delta, `data.breaches` compares the two Assessments invariant by
invariant at each tested value. An invariant is judged at a value only when
its Firing Check fired, it is not a Gap, every run there judged it, and no
planned run is missing. A run that stopped before its end-of-run check judged
nothing it did not break. Each entry of `changes` has one of these kinds:

| `change` | Previous | Current |
| --- | --- | --- |
| `added` | held | broke |
| `fixed` | broke | held |
| `unchanged` | broke | broke |
| `broke_not_judged_before` | not judged | broke |
| `held_not_judged_before` | not judged | held |
| `no_longer_judged` | held or broke | not judged |
| `never_judged` | not judged | not judged |
| `same_gap` | a Gap | the same Gap, with the same reason |

A pair that held in both is left out. Never report a result that is not judged
as a fix or as a pass: its `previous` and `current` say why. `data.breaches.verdict`
is the whole answer: `added`, `broke-now`, `not-judged` or `clear`.

`data.program_changed` and `data.simulation_changed` say what differed between
the runs: when the simulation changed too, say that a moved result may come
from it. Report the added Breaches first. `--html <file>` also writes the
comparison as one self-contained page, such as
`.riptide/assessments/002/delta.html`. A worked example, from the changed line
to what to tell the developer: [`./examples/comparison.md`](./examples/comparison.md).

CI may rerun an existing Assessment's own pinned commands and compare the
result. It never creates an Assessment, so the rerun has no Assessment Context
of its own: copy the saved `assessment-context.json` beside the rerun's Engine
Output, outside `.riptide/assessments/`, and pass the saved Assessment first.
`--fail-on-added-breach` gives the comparison an exit status:

- 0: `clear`. No Breach is new, and every result is judged or is a `same_gap`,
  which is printed.
- 1: the two cannot be compared, or one is not a complete Assessment.
- 2: the arguments are wrong (`delta_arguments_invalid`) or the command failed.
- 3: `delta_breach_added`, `delta_breach_not_judged_before`, or
  `delta_breach_not_judged` when any other result is left open.

An Assessment from Engine 0.13.0 or earlier does not record which invariant
broke at each value, so where something broke its results are not judged. Rerun
its own commands once with this Engine, into a new directory, and compare with
that. Such an Assessment does not record how many runs were planned either, so a
missing run shows only where other tested values have more. It names an
invariant the check could not read only in `scope.step_checks`, so if its file
has lost that field, nothing shows that the invariant was not judged.

Two things no comparison can catch. A run does not list the simulation's own
invariants, so an ID in the Assessment Context that matches none of them still
reads as held. And no digest covers `assessment-context.json`, so a saved
Context edited by hand is taken as it is: never edit the one you compare with.

`riptide delta` fails with `delta_program_mismatch` when the two ran different
programs, with `delta_not_an_assessment` when a directory holds a Blocker
Report or an Out-of-Scope Note, and with `delta_region_mismatch` when the two
Assessments ran different regions; its message names what differs. Follow its
`next` and rerun the previous region, or deliver the new Assessment as the
first of a new region, with no Delta.

The Delta section is required on reruns: when an earlier Assessment in
`.riptide/assessments/` ran the same region, `riptide validate` rejects an
Assessment Context with no Delta (`validate_delta_missing`), a Delta against
any Assessment but the latest such one (`validate_delta_previous_mismatch`),
and a Delta that differs from the Engine's (`validate_delta_mismatch`). The
composed `assessment.md` carries `## Delta` after `## Invariants` and any
`## Breaches`, before `## Engine Output`, naming the previous Assessment and
summarising the moved metrics, the Gaps opened and closed, and the Coverage of
new instructions (see [report.md](./report.md)).

Two kinds of rerun that Engine 0.13.0 accepted are refused now:

- A rerun with a Breach and recorded flows per run, and no Delta
  (`validate_delta_missing`). Engine 0.13.0 could not compare those
  Assessments. Run `riptide delta` and record its Delta.
- A Delta between runs of different programs, or with different flows per run
  (`validate_delta_previous_mismatch`). Rerun with the previous flows, or
  remove the Delta and deliver the Assessment as the first of its region.
