# References & file index

## References

- Riptide source and issues: `https://github.com/riptidesim/riptide`,
  `https://github.com/riptidesim/riptide/issues`
- Engine Output input shape: [`./examples/assessment-input.json`](./examples/assessment-input.json)
- Assessment Context shape: [`./examples/assessment-context.json`](./examples/assessment-context.json)
- Out-of-Scope Note shape: [`./examples/out-of-scope-note.json`](./examples/out-of-scope-note.json)
- Blocker Report shape: [`./examples/blocker-report.json`](./examples/blocker-report.json)
- Two Assessments compared: [`./examples/comparison.md`](./examples/comparison.md)

## Skill file index

- [SKILL.md](./SKILL.md) — the command, the Steering Hint, the Scope
  Declaration, Depth, the Engine commands and the stage list.
- [classify-and-scope.md](./classify-and-scope.md) — Classify (the Economic
  Protocol classification and its evidence rules, family) and Scope (the A–F
  authoring triggers and the region's assumptions).
- [family-library.md](./family-library.md) — per-family personas, Floor
  Invariants and stress scenarios, plus the generic Economic Protocol fallback.
- [worst-case-playbook.md](./worst-case-playbook.md) — per-archetype worst case
  to hunt, axis to sweep, deciding invariant or metric, signal trap, honest
  framing.
- [setup.md](./setup.md) — Setup: the Workspace, the adapter, the sim crate,
  deterministic setup seams, flows, invariants and the sweep.
- [authoring-patterns.md](./authoring-patterns.md) — the library code to wire
  when triggers fire: oracle-account construction, third-party dispatch, the
  sweep + control + invariant scaffold.
- [run-and-surface.md](./run-and-surface.md) — Run (smoke, then the full sweep)
  and Surface (the cartography root).
- [firing-check.md](./firing-check.md) — Firing Check: proving each invariant
  can fire before it counts as held.
- [repair.md](./repair.md) — Repair: failure classes, where to restart, the
  repair budget and readiness states.
- [reuse.md](./reuse.md) — reusing a Workspace: refresh, repair, author
  flows only for new instructions, rerun the previous region, and the Delta.
- [report.md](./report.md) — Report: Out-of-Scope Note, Blocker Report, Engine
  Output, Assessment Context, the Delta, the composed report, the validation
  gate and delivery.
- [causal-trace.md](./causal-trace.md) — the Causal Trace for each Breach.
- [honesty.md](./honesty.md) — the honesty rules and the three
  runtime-enforced execution-honesty gates.
