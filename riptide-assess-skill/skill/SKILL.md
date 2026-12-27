---
name: riptide-assess
description: >-
  Produce a Riptide Assessment of a Solana Economic Protocol: deterministic,
  fixed-seed simulations of the program's real compiled binary, with Coverage,
  Gaps, Firing-Checked invariants, Breaches with replay commands, and the exact
  commands that reproduce every figure. Use when the user says "assess my
  protocol", "is my protocol safe", "run Riptide on this", "give me a risk
  assessment", or "riptide-assess", or points at a lending, AMM, perps,
  liquid-staking, stablecoin or other value-bearing Solana program. Runs start
  to finish without pausing for input; an optional Steering Hint narrows scope.
user-invocable: true
---

# riptide-assess

Riptide produces an **Assessment** of a Solana program: simulation evidence
over a declared, fixed-seed region, gathered by running the program's real
compiled binary, together with the exact commands that reproduce it. An
Assessment is simulation evidence, **not an audit signoff**, not formal
verification and not a mainnet prediction. Hold that boundary in every claim.

## The command

There is one user command: `/riptide-assess`, invoked inside the user's repo.
Everything else in this bundle is a stage of that command, not a separate
entry point.

The **Steering Hint is the only input.** It is optional free text passed with
the command, such as a program path (`programs/vault`), a focus area
("liquidation cascades") or a Depth request ("deep"). Read it once at the start
and let it narrow scope. With no Steering Hint, assess the whole repo at
Default Depth.

The Skill never pauses for input. Wherever a fact is missing or two readings
are plausible, pick the reading the evidence favours, record it as an
assumption in the **Scope Declaration**, and continue. Each assumption carries
its reason and the overriding Steering Hint that would change it, so correcting
the Skill takes one rerun:

```text
assumption: target is programs/vault (two programs found; vault holds the pool accounts)
reason:     only programs/vault declares a token vault and a price account
override:   /riptide-assess programs/staking
```

The Scope Declaration sits at the top of every Assessment and records which
Depth ran.

## Depth

| Depth | Chosen by | Region | Budget |
|---|---|---|---|
| Default | no Depth in the Steering Hint | critical (P0) instructions on one stress axis | `seeds_per_value = 4`, at most 7 axis values, 3 repair attempts per failure |
| Deep | a Steering Hint requesting depth ("deep", "thorough") | P0 and P1 instructions over several axes plus a 2-D interaction sweep | `seeds_per_value = 8`, at most 11 values per axis, 5 repair attempts per failure |

## The Engine

The **Engine** is the deterministic simulation machinery: the `riptide` CLI and
the sim runtime. The Skill is its only driver. Users never run it, and the
Assessment never directs them to.

**Version Pin:** `0.13.0`, the one Engine version this Skill release names.
The Skill and the Engine are released together, so this is also the Skill's
own version.

The Skill resolves the Engine only through npm at the Version Pin. Every
Engine command runs as:

```bash
npx --yes @riptidesim/cli@0.13.0 <command>
```

This bundle writes that invocation as `riptide <command>` for short. Never run
a `riptide` found on PATH, never run an installer script, and never resolve
another version: results must match everyone else on this Skill release.

- The Assessment Context, the Out-of-Scope Note and the Blocker Report record
  the Version Pin as both `skill_version` and `engine_version`. The gate
  rejects an output whose `engine_version` is not the Engine running it.
- Every rerun command an Assessment lists, and every Breach's replay command,
  is written out in full as `npx --yes @riptidesim/cli@<Version Pin> <command>`,
  so a teammate reproduces it with the pinned Engine rather than whatever is
  installed.
- Pass `--json` to every Engine command that accepts it and read the result
  from stdout. On an error, follow the `next` field before improvising.
- No Engine command reads stdin. A command that appears to wait is a defect to
  report, not a prompt to answer.
- Every file the Skill writes to drive the Engine (`Riptide.toml`, adapters,
  the sim crate) is an **Internal Artifact** in the `.riptide/` **Workspace**.
  The agent owns them; the user is never directed to write or edit one.
- Never commit anything. The last line of every delivery names `.riptide/` as
  the one thing left for the user to commit, so anyone can rerun the
  Assessment.

### Prerequisites

First contact is silent: check the host before any stage runs, in this order,
and install nothing but the pinned Engine.

| Prerequisite | Check | Passes when |
|---|---|---|
| `node >= 20` | `node --version` | it prints `v20` or later |
| `cargo` | `cargo --version` | it exits 0 |
| `cargo-build-sbf` | `cargo-build-sbf --version` | it exits 0 |
| the Engine | `npx --yes @riptidesim/cli@0.13.0 --version` | it prints `0.13.0` |
| `anchor`, only when an Anchor program has no `target/deploy/*.so` yet | `anchor --version` | it prints the `anchor_version` that `Anchor.toml` `[toolchain]` pins, or any version when none is pinned |

If any check fails, stop and deliver a **Blocker Report** that names the
missing piece: `blocker.command` is the failed check, the Gap's `subject` is
the prerequisite, and its `unblock` says what to install. Do not start a
partial run. The Blocker Report is gated like any other output, except when
`node >= 20` itself is missing: the Engine cannot run the gate then. →
[report.md](./report.md)

### Engine commands

Use only these commands; never invent flags or subcommands. Pass `--json` to
every one of them: each writes one envelope to stdout, and on failure its
`error.code` and `error.next` name the repair to make.

- `riptide init --json` — scaffold the Workspace (non-interactive).
- `riptide readiness <dir> --json` — read-only repo classification evidence
  and the pipeline stage the repo has reached (`data.support.current`, with
  the command for the next stage in `data.nextActions[0]`), plus toolchain presence and adapter load and lint under `data.health`. A
  warning-only health check is still `ok: true`; a failing one is
  `health_checks_failed`, with the full report still in `data` and the first
  failing lint finding in `error.next`.
- `riptide sim generate --adapter <adapter.toml> --json` — scaffold the sim
  crate with the family's Floor Invariants wired in, listed under
  `data.floor_invariants`. Unresolved tick-0 seams come back as
  `sim_setup_gaps`. `data.unchecked_invariants` lists each invariant the sim
  leaves out because a field it reads has no known offset; fix the adapter
  until it is empty.
- `riptide sim refresh --adapter <adapter.toml> --dir .riptide/sim --json` —
  regenerate builders after IDL changes without touching authored flows.
- `riptide sim draft-recipe --adapter <adapter.toml> --json` — draft a
  `[genesis]` setup recipe from the IDL (`data.recipe`) and the decisions it
  leaves (`data.decisions`); see [setup.md](./setup.md).
- `riptide sim lint <sim-dir> --json` — validate the sim manifest.
- `riptide sim run <sim-dir> [--iterations N] [--flows N] [--seed HEX] --out <dir> --json`
  — run the sweep declared in `[sim.sweep]`. A compile error is
  `sim_build_failed`; a failing iteration is `sim_run_failed` with its seed.
  An iteration stopped in tick-0 setup (`init`, or a `[genesis]` step or
  expect) is `sim_setup_failed`: fix the setup it names; it is never a finding.
  A crate whose adapter or IDL changed since it was generated is
  `sim_generated_stale`: run the `sim refresh` its `next` gives, then rerun.
  A run you stop leaves no result and is not resumed: rerun it, or delete its
  folder, since `assess` refuses a run that did not finish.
- `riptide sim debug <sim-dir> --seed <hex> [--at <axis>=<value> ...] [--flows N] --json`
  — replay one iteration with verbose labelled transaction logging, returned
  as `data.log`, plus the `data.parameters`, `data.metrics` and
  `data.invariant_fires` it recorded; `data.status` is `breached` when an
  invariant fired. A swept sim needs one `--at` per axis: the iteration's
  `parameters`.
- `riptide sim surface <artifact-dir> --sim <sim-dir> --json` — build the cartography
  root the Assessment reads.
- `riptide sim fork --address <pubkey> --out <path> --json` — fetch or reuse an
  account snapshot cache.
- `riptide review <path> --json` — review a run's artifact directory, a
  surfaced root or a retained case.
- `riptide assess <guided-sim-root> --json [--input <json>] [--brief] --out <dir>`
  — render the Engine Output for the Assessment.
- `riptide validate <assessment-dir> --json` — the gate on whatever the run
  delivers. It recognises an Assessment (intact Engine Output, a schema-valid
  Assessment Context reporting every Floor Invariant, no unfired invariant
  as held, no invariant as held that broke in the run, and every Breach with its pinned replay command and Causal Trace,
  the required `assessment.md` sections), an Out-of-Scope
  Note or a Blocker Report, and names it as `data.kind`. Failures list every
  problem under `data.problems`. On a rerun it also requires the Delta.
  `--html` also writes the page to deliver, named in `data.html`.
- `riptide delta <previous-assessment-dir> <assessment-dir> --json` — the
  deterministic Delta between two Assessments of the same region, as
  `data.delta`, and the Breaches added, fixed and unchanged at each tested
  value, with every result not judged, as `data.breaches`. `--html <file>` writes the comparison as a page;
  `--fail-on-added-breach` gives an exit status to CI that reruns an existing
  Assessment.

## The flow

Classify → Scope → Setup → Run → Firing Check → Repair → Surface → Report

Work in one continuous session and emit one short progress line as each stage
starts (`riptide-assess: setup — generating the sim crate`), so a long run does
not look hung. A stage may be handed to a subagent where the host supports
one; nothing in the flow requires it.

When the Workspace already exists, reuse it: keep the authored adapter,
flows, invariants and sweep, refresh builders from the current IDL, rebuild,
repair what broke, and author flows only for new instructions. Rerun the
region the previous Assessment declared, render the new Assessment under its
own name in `.riptide/assessments/`, and record the **Delta** that
`riptide delta` computes against the previous one. The Delta section is
required on reruns. → [reuse.md](./reuse.md)

### 1. Classify

Decide whether the target is an **Economic Protocol** (a value-bearing
mechanism: pooled assets, prices, solvency) from IDL and source evidence, then
name its family. The classification follows the evidence rules: one cited economic
signal puts the target in scope, and only positive evidence of no signal at
all takes it out. A target that is not an Economic Protocol ends the run,
about a minute in, with an **Out-of-Scope Note** that points to code-level
auditing tools and passes `riptide validate`. A protocol that matches no known
family is still in scope and continues through the generic fallback. →
[classify-and-scope.md](./classify-and-scope.md)

### 2. Scope

Check every critical instruction against the A–F authoring triggers, pick the
worst case to hunt and the stress axis, choose the **Floor Invariants** for the
family, and write the Scope Declaration. →
[classify-and-scope.md](./classify-and-scope.md),
[family-library.md](./family-library.md),
[worst-case-playbook.md](./worst-case-playbook.md)

### 3. Setup

Author the adapter, generate the sim crate, fill every setup seam with
deterministic facts, and author flows, personas, invariants and the sweep. →
[setup.md](./setup.md), [authoring-patterns.md](./authoring-patterns.md)

### 4. Run

Lint, run a one-seed smoke, then run the full sweep. →
[run-and-surface.md](./run-and-surface.md)

### 5. Firing Check

Prove each invariant, every Floor Invariant included, can fire by injecting a
known violation. An invariant that has not passed its **Firing Check** never
counts as held; it is downgraded to a Gap. →
[firing-check.md](./firing-check.md)

### 6. Repair

Classify each failure, repair the responsible layer, and rerun from the
earliest affected stage within the Depth's repair budget. →
[repair.md](./repair.md)

### 7. Surface

Build the cartography root (`campaign-summary.json`, `risk-surface.json`,
`retention-manifest.json`) that the Engine reads to render its output. →
[run-and-surface.md](./run-and-surface.md)

### 8. Report

Render the **Engine Output** with `riptide assess` into a new Assessment
directory, write the
**Assessment Context** next to it (Scope Declaration, Depth, Coverage, Gaps, invariant
provenance, Firing Check results, Breaches, and the Delta on a rerun), compose `assessment.md` from
both, and run `riptide validate` on the result. Deliver only once that gate
passes. Every **Breach**
carries its exact seed replay command against the pinned Engine and a
**Causal Trace** written from the replay log, and is worded as simulation
evidence, never as a vulnerability. When **Coverage** is
zero, deliver a Blocker Report instead of an Assessment, naming every Gap; the
gate rejects a zero-Coverage Assessment. Neither an Out-of-Scope Note nor a
Blocker Report describes a risk surface. →
[report.md](./report.md), [causal-trace.md](./causal-trace.md)

## Evidence rules

- **Coverage** is the instructions and actors the simulation exercised; every
  Assessment is graded by it. **Region Coverage** is the swept axes and cells
  the run probed. Never let one stand in for the other.
- Each part of the program the simulation did not exercise is a **Gap**, with
  the reason and what would unblock it. A Gap is never evidence of safety.
- Invariants the agent adds on top of the Floor Invariants are labelled as
  agent-authored.
- The honesty rules are non-negotiable: [honesty.md](./honesty.md).
- File index and references: [resources.md](./resources.md).
