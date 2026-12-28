# Changelog

## Unreleased

### Fixed

- **`riptide sim` could run another project's simulation.** With a target or
  build folder shared between projects (`CARGO_TARGET_DIR`, or `target-dir` /
  `build-dir` in a cargo config), two sim crates of the same name overwrite each
  other, and cargo takes the other's binary as fresh: the run, with the other
  project's program, was reported as this one's. Riptide now builds each sim crate
  in a folder of its own: its `target/`, or a subfolder of the shared one.
  This covers a folder shared through the variable or those config keys, and
  projects whose `target/` links lead to one folder.
  Releases from 0.12.0 on are affected (0.12.0 and 0.13.0 on npm); with those,
  unset the variable and the config key, or remove the link.

### Stricter on purpose

These were accepted by Engine 0.13.0 and are refused now. Each refusal names
its repair in `next`.

- **A broken invariant that the Assessment does not report.**
  `riptide validate` accepted an invariant as `held`, left out, or as a Gap
  although its Firing Check fired, while the run showed it broke.
  `validate_breach_unreported`: "assessment-context.json reports invariant
  "no_bad_debt" as held, but the run shows it broke at oracle_price 65 in 4 of
  4 runs and at oracle_price 50 in 4 of 4 runs". When the Engine Output does not
  name the invariant: "reports no Breach, but the run shows an invariant broke
  at …", also when another invariant is a Gap.
- **A Breach that the run does not show.** `validate_breach_unevidenced`:
  "reports a Breach of invariant "no_bad_debt" at seed … at oracle_price 100,
  but the run shows no invariant broke there". Other endings are "but the run
  shows it broke only at …", "but the run shows it never broke", "but the run
  shows it broke there at another seed" and "a value the run did not test".
- **A rerun with a Breach and recorded flows per run, and no Delta.** Engine
  0.13.0 could not compare those Assessments, so its gate let the missing Delta
  through. `validate_delta_missing`: "002 reruns the region of Assessment 001
  but its Assessment Context has no Delta; `riptide delta` in Engine 0.13.0
  refused an Assessment with a Breach replayed with --flows, and this Engine
  compares it".
- **A Delta between runs of different programs, or with different flows per
  run.** `validate_delta_previous_mismatch`: "002 records a Delta against 001,
  but the two are not comparable: flows per run: 20, then 40". `riptide delta`
  refuses the same pairs with `delta_program_mismatch` ("is not an Assessment
  of the same program as") and `delta_region_mismatch` ("ran a different region
  from").
- **An `engine_version` that is not an exact version**, such as an npm alias.
  `riptide delta` accepted it. `validate_context_schema_invalid`: "engine_version:
  must be an exact Engine version, such as 0.13.0".
- **Wrong arguments to `riptide delta` exit 2**, not 1, with
  `delta_arguments_invalid`.

### Added

- `riptide validate --html` writes the Assessment or Blocker Report as one
  self-contained page: what broke, the first tested value it broke at, its
  replay command, and what was not judged.
- `riptide delta` compares two Assessments invariant by invariant at each tested
  value (`data.breaches`). `--html <file>` writes the comparison as a page, and
  `--fail-on-added-breach` gives an exit status to CI that reruns an existing
  Assessment. A result left open for the same documented Gap on both sides is
  printed and passes; any other result left open fails.
- `riptide sim surface` records in how many runs each invariant broke, held and
  was not judged at each tested value.
  Older Engine Output still validates and renders; what it does not record is
  shown as not judged.
- The Assessment of a sweep names the calls the simulation sends with a
  slippage limit of 0 (an arg such as `min_amount_out`), which accept any
  price, with the personas that send them, and says beside a Breach which runs
  that broke the invariant landed one (`scope.any_price`).
- `riptide validate` lists the invariants reported as `held` that the run
  cannot confirm, as `data.invariants.not_judged`, and no longer counts them in
  `data.invariants.held`. It does not refuse them.
- **`account_entries` on an instruction** names the `[accounts]` entry that
  fills a slot, for two calls that use one slot name for different accounts:
  `account_entries = { vault = "fee_vault" }`. `{}` leaves out the
  optional accounts the adapter does not declare.
- `riptide init` maps calls on programs where it mapped none before. It names the
  file and line that declares each account, or marks the account a guess to check,
  and lists each instruction it left out with the reason and the next step.
- `riptide init` prints each argument it sends as 0, such as a slippage limit.

### Changed

- `riptide assess` no longer writes a declared `ready_to_send` when any run broke
  an invariant, stopped with an unexpected error or panicked. It writes the
  verdict it derives instead, such as `needs_campaign_tuning`.
- `riptide init` no longer takes a stored admin's or oracle's signature for a
  persona's, so it maps fewer calls on some programs.
- `riptide sim generate` warns when an adapter without `account_entries` fills
  an optional account it does not declare.
- TOML is read by toml 5.0.1 and schemas are checked by zod 4.6.7.

### Fixed

- **A run without a sweep in which an invariant broke is no longer
  `ready_to_send`.** `assess` read only its errors and panics, in 0.13.0 too,
  so `assessment.md` said that no accounting-invariant breach was observed. The
  verdict is now `blocked`, and the report names the invariant and the number
  of runs. Assess such a run again if you relied on that verdict.
- The default headline claim of a run without a sweep no longer says that no
  unexpected error or panic was observed when there was one, or when the run did
  not pass.
- **An interrupted run is never read as a finished one.** Ctrl-C, a kill or a
  closed terminal stops the simulation that `sim run --out` started, which used
  to keep running, and removes temporary folders. The run folder then says the
  run did not finish, and `assess` refuses it with `assess_run_unfinished`
  instead of assessing another run, or an earlier surface, in the Workspace.
  `--out` receives the result only once the run has finished; a run refused
  with `sim_run_inputs_changed` or `sim_run_sources_unknown` used to leave a
  document there that `assess` accepted.
- **Outputs are written whole.** A kill or a full disk no longer leaves half an
  `assessment.json`, surface, run document or account snapshot.
- **Failures name what happened.** A folder that cannot be written, a full
  disk, a simulation killed by a signal, a missing Rust toolchain, a build out
  of memory and a PDF the browser did not print each have a message and a
  `next`. `sim run --json` printed no envelope for the first two.
- **`sim run --out` no longer succeeds without a result**: it exits 2 with
  `sim_run_result_missing`, where it exited 0 with `run: null`. A second run
  into a folder in use exits 2 with `sim_run_out_busy`.
- **Two failures of `sim run` and `sim debug` have a new code and exit
  status.** A simulation killed by a signal exits 128 plus the signal's number
  (137 for SIGKILL, 139 for a segfault) with `sim_runner_killed`; it exited 1
  with `sim_runner_failed`. A missing Rust toolchain behind an installed
  `cargo` exits 2 with `sim_cargo_unavailable`; it exited 1 with
  `sim_build_failed`.
- `riptide delta` no longer rejects an Assessment whose Breach replays with
  `--flows`.
- Every TOML error names its file and line.
- The generated executor sent too few accounts, or a wrong address, to a program
  with nested account groups or `#[event_cpi]`.
- An error of a native program was reported as "Refused by: Anchor".
