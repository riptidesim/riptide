# Changelog

## Unreleased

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
  at …".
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

- `riptide init` no longer takes a stored admin's or oracle's signature for a
  persona's, so it maps fewer calls on some programs.
- `riptide sim generate` warns when an adapter without `account_entries` fills
  an optional account it does not declare.
- TOML is read by toml 5.0.1 and schemas are checked by zod 4.6.7.

### Fixed

- `riptide delta` no longer rejects an Assessment whose Breach replays with
  `--flows`.
- Every TOML error names its file and line.
- The generated executor sent too few accounts, or a wrong address, to a program
  with nested account groups or `#[event_cpi]`.
- An error of a native program was reported as "Refused by: Anchor".
