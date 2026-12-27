# Setup — the guided-sim authoring contract

With the target classified and the triggers scoped, author the adapter,
generate the project-owned sim crate, build tick 0 from a setup recipe or fill
the setup seams with deterministic facts, and author the flows, personas, invariants and sweep. Every file here is
an Internal Artifact in the `.riptide/` Workspace: the agent writes and repairs
all of it.

## a. The Workspace

The Engine simulates the compiled program and maps instructions from its IDL,
so build before anything else when `target/deploy/<program>.so` or
`target/idl/<program>.json` is missing:

```bash
anchor build             # an Anchor program; cargo build-sbf for a native one
riptide init --json      # only when .riptide/ is absent
```

Build first: `riptide init` reads the IDL to map instructions and declare
accounts, and without one it writes only a thin scaffold. When init already ran
before the build, rerun it with `--force`. A build that fails is a Blocker
Report whose `blocker.command` is the build command.

`riptide init` never reads stdin. It writes one adapter per detected program
and the Workspace ignore file `.riptide/.gitignore`, which excludes build
output and run scratch (`target/`, `runs/`, `last-run.json`) so the rest of
`.riptide/` can be committed. When the Steering Hint names one program, pass
`--program <name>`. When several programs are detected and no Steering Hint
narrows them, scaffold all of them and record the chosen target in the Scope
Declaration.

`riptide init --json` returns, per adapter, what it mapped and what it did not:

- `mappings`: each mapped instruction with what fills each account slot.
  `evidence = "proven"` means the IDL or the program's source declares it, at
  the lines in `at`, down to constants or the actor. It says nothing of checks
  inside the handler. For every `guessed` one, `basis` names what is not fixed:
  read the handler and confirm or correct it before a run relies on it;
  `[lineage].inferred_assumptions` lists the same guesses.
- `unmapped_instructions`: every other instruction with its `reason` and
  `next`. When `accounts_resolved` is true, `next` holds the `[instructions]`
  line that maps it: fill in each `<type>` value, then add its `[actions]`
  entry and a persona weight. One withheld because only a stored key may sign
  belongs in setup or a hand-authored flow.
  A slot the source leaves open is never mapped: a token account with no mint
  named, `a == b || a == c`, a constant whose address is not in the source, an
  accounts struct defined twice. `reason` names the line and the entries it
  could be; read the handler and choose.
- `readiness`: `rejected`, `needs_setup` or `ready`, the same verdict
  `riptide readiness` gives.

Init reads the source under `programs/` for account types and constraints, so
run it in the program's own repo when there is one: from the IDL alone it
resolves fewer accounts and guesses more of them.

A thin init scaffold is normal input, not an unfinished user task. Own
adapter, persona, flow, sweep and invariant authoring from it.

### Reusing an existing Workspace

When `.riptide/` already carries authored choices, they are source-of-truth
inputs, not disposable scaffolding:

- Preserve selected personas in the adapter unless source facts prove a
  persona cannot execute against it. A removed or renamed persona goes into
  the Scope Declaration with the reason.
- Preserve selected flow emphasis and existing `.riptide/sim/Riptide.toml`
  sweep values for `name`, `values`, `seeds_per_value` and the persona mix
  unless a bounded run proves a value invalid. A changed value goes into the
  Scope Declaration with before/after values.
- Sweep and flow defaults may differ per run (a baseline run sweeps a narrow
  axis, a stress run a wider one). Report those as existing run settings, not
  as rewrites.
- A single `--seed <hex>` with low `--iterations` is for bounded smoke gates
  only. Do not rewrite the stored `[sim.sweep] seeds_per_value` just because
  the smoke used a one-seed override.
- Any other changed persona, flow, invariant, setup seam or sweep is recorded
  with the validation reason for the change.
- The full rerun procedure, from refresh to the Delta, is in
  [reuse.md](./reuse.md).
- After IDL changes, refresh the generated builders without overwriting
  authored flows:

  ```bash
  riptide sim refresh --adapter .riptide/adapters/<program>.toml --dir .riptide/sim --json
  ```

## b. Author the adapter

`.riptide/adapters/<program>.toml` declares account shape, instruction
mappings, scheduled actions, observations, personas, invariants, semantics,
oracle channels and `[lineage]`. Fill or repair it before generating the sim
crate.

- If `program_so` and `idl_path` are both set, the runtime is Generic SBF/IDL,
  even when a `protocol = "lending"` hint remains.
- For mapped IDL instructions, every required IDL account must be represented
  by `[accounts.<name>]`, a signer seat the persona actor fills (the first
  signer, and any later one such as `payer` that the IDL ties to no stored
  state), a well-known program/sysvar alias, or an IDL literal `address`. A
  signer with a `has_one` relation (an admin, a manager) must be that stored
  key: setup reports it as an `additional_signer` gap.
- An instruction with several args is still a persona action. `amount` names
  the arg the persona's sized amount fills; give every other arg under `args`,
  either a literal or a per-persona value the persona declares in
  `persona_args`, so one instruction serves different personas (a buyer of A
  and a buyer of B):

  ```toml
  [instructions]
  swap_exact_tokens_for_tokens = { action = "swap", amount = "input_amount", args = { swap_a = "@persona.swap_a", min_output_amount = 0 } }

  [personas.buys_b]
  action_weights = { swap = 1 }
  persona_args = { swap_a = true }
  ```

  `sim generate` refuses a persona that can send the action without the value
  (it would send 0 or false), or with one that does not fit the arg's type.

  A field of an args struct is named by its path, and quoted as a key:
  `amount = "args.amount_in"`, `args = { "args.min_out" = 0 }`. An enum arg
  takes the name of a variant without fields, and an option takes `"none"`.

  Write an integer above 9007199254740991 as a decimal string
  (`max_amount_in = "18446744073709551615"`): TOML numbers that large are
  rounded when read, so the adapter refuses them.
  `[lineage].unsupported_fields` lists every such instruction `init` left
  unmapped; map it this way rather than leaving it out of the persona model.
- Do not omit setup-heavy accounts just because generated setup fills their
  bytes later. Declare bindings for accounts like `price_update_v2`,
  `receipt_mint`, reserve vault/token accounts and per-agent token accounts.
- An account named unlike the IDL type it holds declares
  `idl_type = "<Type>"`, so `space = "auto"`, `[observations.auto]` and the
  tick-0 discriminator use that type.
- A slot is filled by the `[accounts.<name>]` entry of its own name. When two
  instructions put different accounts in slots of one name (a deposit's
  `owner_tokens` holds USDC, a stake's holds the staked token), declare an entry
  for each and name it in the mapping's `account_entries`:
  `deposit = { action = "deposit", amount = "amount", account_entries = { owner_tokens = "owner_tokens_usdc" } }`.
- An optional account with no entry is left out only when the mapping has
  `account_entries`; `account_entries = {}` is enough. Without it the sim sends
  the persona actor in a second signer seat and the default address elsewhere,
  as 0.13.0 did, and `sim generate` warns.
- An account inside a nested account group is named by its own slot name, or
  `<group>_<name>` when two slots of the instruction share one.
- An account that holds no data, such as a PDA that only signs (a pool
  authority), declares `space = 0`: genesis records its address and
  allocates nothing. Never pad it with a placeholder size.
- `[[scheduled_actions]].accounts` must name declared `[accounts.*]` entries.
- Top-level `[[invariants]]` may reference only keys declared in
  `[observations]`. Remove snapshot metrics such as `active_agents`,
  `utilization`, `cumulative_bad_debt`, `cumulative_liquidations`,
  `oracle_price` and `tick` unless the adapter declares them as observations.
- Always include `[lineage]` with the IDL source, assumptions and unsupported
  surfaces.

Validate after every adapter edit:

```bash
riptide readiness . --json
```

If `data.health` names an adapter field error, fix that field before moving
on. Each adapter's `findings` lists what its lint found: fix every `fail`;
a `warn` names IDL surface the adapter neither maps nor lists in
`[lineage].unsupported_fields`, so map it or list it there. A signer seat the
persona actor fills needs no `[accounts]` binding. If the health check passes but a later sim load fails on missing account
bindings, repair the adapter and rerun readiness — that is a `CLI validation gap` (see
[repair.md](./repair.md)).

## c. Generate the sim crate

```bash
riptide sim generate --adapter .riptide/adapters/<program>.toml --json
```

This scaffolds `.riptide/sim` with `Riptide.toml`, `src/flows.rs`,
`src/invariants.rs`, `src/violations.rs` (one Firing Check violation per
invariant, see [firing-check.md](./firing-check.md)), generated `types.rs` / `accounts.rs`, a `services/`
directory and `setup-gaps.json`, which names every tick-0 seam the Engine
refused to invent. Setup code carries `TODO(setup)` markers where pre-tick-0
state must exist. `types.rs`, `accounts.rs`, `executor.rs` (the persona
roster and the executor for every mapped instruction) and `semantics.rs` (the
adapter's `[semantics]` invariants and the family's Floor Invariants, with
their Firing Checks) are rewritten from the adapter on every generate: change
personas, mappings or `[semantics]` in the adapter and rerun
`riptide sim generate`, never by editing them. Put the tick-0 setup,
authored actions, dynamic account resolution and service models under
`flows.rs`, `invariants.rs`, `violations.rs` and `services/`, which generate
writes once and then preserves.

## d. Prefer a setup recipe

When the program's own instructions can build tick 0 (an Anchor program that
creates its config, pools or vaults through instructions, or a native program
whose initializers fill accounts the client allocates), describe the setup
as a `[genesis]` recipe in the adapter instead of writing Rust. Set
`format = 2` at the top of the adapter and spell `[state_mapping]` as
`[state]`. `riptide sim generate` checks the recipe against the IDL and writes
`src/genesis.rs`, rewritten on every generate like `types.rs`.

Start from a draft: `riptide sim draft-recipe --adapter <adapter.toml> --json`
returns `data.recipe`, the setup instructions the actions depend on in the
order their accounts need, with mint fixtures, derived references, signer
seats and exports filled in from the IDL, and `data.decisions`, what the IDL
cannot say. Every value it cannot know is a `<decide: ...>` placeholder that
`generate` refuses. Make each decision, append the tables, then generate and
fix what it names. The worked example is the token-swap recipe,
[`fixtures/recipes/token-swap/adapter.toml`](https://github.com/riptidesim/riptide/blob/main/fixtures/recipes/token-swap/adapter.toml):

```toml
format = 2

[[genesis.actors]]            # one per on-chain user; agents run in this order
id = "ana"
persona = "lp"

[[genesis.fixtures]]          # SPL state the program does not create itself
id = "usdc"
kind = "mint"
decimals = 6
[[genesis.fixtures]]
id = "usdc_ata"
kind = "token_account"
mint = "@usdc"
ata = true
for_each = ["ana"]
owner = "$actor"
amount = 20_000_000_000

[[genesis.steps]]             # one program instruction, sent as written
id = "pool"
instruction = "create_pool"
signers = { payer = "admin" }               # every signer seat, and only those
accounts = { amm = "@amm.amm", mint_a = "@usdc", mint_b = "@sol" }
expect = [{ account = "@pool.pool_account_a", owner = "token", mint = "@usdc", amount = 0 }]

[[genesis.exports]]           # every [accounts] role the sim reads
role = "pool"
from = "@pool.pool"
```

- **Program accounts.** A native program reads its state from accounts the
  client creates before calling it, owned by the program and zeroed. Declare
  each as a fixture and its initializer fills it, as in
  [`fixtures/recipes/lending-pool/adapter.toml`](https://github.com/riptidesim/riptide/blob/main/fixtures/recipes/lending-pool/adapter.toml):

  ```toml
  [[genesis.fixtures]]
  id = "position"
  kind = "program_account"
  account = "Position"        # the IDL account type: its size (49 bytes)
  for_each = ["ben", "carla"]
  ```

  `space = <bytes>` sizes an account the IDL does not describe, or one whose
  type has a vec or string (the capacity); with `account` it must be at least
  the type's size. `address = "fresh:<name>"` makes it a keypair that can
  sign. An account the IDL derives (a PDA) is the program's to create, so a
  fixture cannot fill that slot. When every action a run sends is refused
  with the same error (`UninitializedPool`), the state accounts were never
  initialized: add these fixtures and the initializer steps.
- **References.** `@<fixture>` is a fixture's address, `@<step>.<account>`
  an account a step used (`@seed[$actor].<account>` for a per-actor step),
  `admin` the sim's admin and `$actor` the actor a `for_each` entry runs for.
- **Signers and accounts.** Bind every signer seat of the instruction under
  `signers`. Leave out any account the IDL derives (PDAs, ATAs, programs); a
  bound one is checked against the derivation. An account the IDL cannot
  derive must be bound under `accounts`.
- **Values.** `args` gives every instruction argument; `args_for` overrides
  them per actor. `{ gen = "pubkey", name = "amm_id" }` names a value
  generated from the seed, so each iteration's setup is reproducible. An
  arg whose IDL type is a struct is a table of every field, an array or vec
  a list, an enum the name of a variant with no fields:
  `config = { ltv_bps = 7500, mode = "Isolated", caps = [1_000, 2_000] }`.
  Each field takes any value an arg does, a swept one included, so a pool's
  `ltv_bps` can be the sweep's axis.
- **Swept values.** A token account's `amount`, an actor's `lamports` or an
  unsigned integer arg or struct field can come from the sweep:
  `amount = { sweep = "taker_funding_pct", scale = 20_000, default = 150 }`
  is the run's `taker_funding_pct` coordinate times 20 000, rounded down, so
  with an offer wanting 2 000 000, `100` funds a taker exactly. `default` is
  used only in a run that sweeps nothing; a run that sweeps a different axis
  fails setup naming both, so a misspelt axis cannot leave every coordinate
  the same. `sim run` warns before the build about a recipe value that
  rounds to one value at every coordinate, and the `sweep_read` gate fails a
  sweep in which no flow read the axis and the recipe's values on it came out
  the same at every coordinate. Declare the axis in
  `[sim.sweep]` in the crate's `Riptide.toml`.
- **Checks.** Each `expect` entry checks an account after its step
  (`exists`, `closed`, `owner = "program" | "token" | "system"`, `mint`,
  `authority`, `amount`, `amount_gt`). Write one for every account a later
  step or flow relies on.
- **Exports.** Export every role a semantic check reads; `generate` refuses a
  recipe that does not, naming the role. An action's accounts come from an
  export or a binding: an actor given neither skips that action, and the
  Assessment names the account it was never given.
- **Bindings.** `[[genesis.bindings]]` fixes the accounts one actor's actions
  of one instruction use, ahead of the exports: Ben always takes Ana's offer.
  A bound account the IDL derives from the others is checked against the
  derivation once at the end of setup, where a contradiction is
  `sim_setup_failed` naming the actor, and again on every action. Once a bound account is closed (Ben took the
  offer), his next `take_offer` is a skip naming it, not a send. Choosing
  among live accounts at action time is not supported.

  ```toml
  [[genesis.bindings]]
  actor = "ben"
  instruction = "take_offer"
  accounts = { maker = "ana", offer = "@offer[ana].offer", vault = "@offer[ana].vault" }
  ```
- **Not yet supported:** snapshot accounts; `generate` refuses them. Use `flows::after_genesis` for anything
  else tick 0 needs: it runs once after the recipe. A recipe crate has no
  `flows::init`; `generate` refuses a preserved one and says what to move.

When a step or expect fails, `riptide sim run` stops with `sim_setup_failed`
naming it. That is a broken setup, never a finding: fix the recipe and rerun
`sim generate`. After editing the adapter, `sim run` refuses the crate as
`sim_generated_stale` until you run the `sim refresh` it names.

Hand-write `flows::init` (section e) only when the setup needs state no
instruction creates: foreign program accounts, oracle bytes or snapshots.

## e. Fill the setup seams

Fill every `TODO(setup)` seam and every `setup-gaps.json` entry with
**deterministic facts** — account bytes, SPL mints/vaults, PDAs, sibling
programs, oracle accounts — derived from local source, IDL, tests, constants
and fixtures. Fixed amounts, fixed decimals, fixed seeds, no network calls.

A `program_constrained_address` gap whose reason names a
`types::<instruction>(program_id).resolve(...)` call is already derivable: the
generated `resolve` reproduces the IDL's seeds. Author the setup by calling
the program's own initializing instructions (`create_amm`, `create_pool`, ...)
built with `resolve`, and read each address back with
`resolved_accounts()?.<account>.pubkey` (see
[authoring-patterns.md](./authoring-patterns.md)). Copy seeds into
`[accounts.<name>].pda` only when no instruction derives the account.

The crate may build with `TODO(setup)` seams still present, but
**TODO-only setup is not acceptable** when setup-heavy accounts are required
and derivable. Before declaring a blocker, inspect source, tests, IDL, dependency
types, constants and local fixtures for account owners, discriminators, sizes,
PDA seeds, feed IDs and serialization.

For external-owned accounts such as oracle receiver accounts, use local
account bytes, checked-in snapshots or fork-cache entries. For Pyth
`PriceUpdateV2`, use `riptide_sim::oracle::PythPriceUpdate` instead of
hand-rolled bytes; other protocol-specific layouts stay project-owned. If the
exact layout, owner, feed ID or serialization cannot be determined from local
facts or an explicit `.riptide/sim/Riptide.toml` snapshot, record
`blocked = missing deterministic <fact> for guided-sim setup`, naming the
account and instruction. That surface becomes a Gap whose unblock is the
missing fact. Never hide it behind a vague TODO comment.

Declare external programs, accounts and forked snapshots generically in
`Riptide.toml` (never teach the Engine protocol-specific layouts):

```toml
[[sim.programs]]
address = "<program-id>"
program = "../target/deploy/dependency.so"

[[sim.accounts]]
address = "<account-pubkey>"
filename = "fixtures/accounts/dependency-account.json"

[[sim.fork]]
address = "<mainnet-account-pubkey>"
cluster = "mainnet"
filename = "fork-cache/mainnet/dependency-account.json"
overwrite = false
```

## f. Author flows, personas, invariants and the sweep

Map triggers to seams: A → typed builders; B → deterministic oracle-account
bytes in setup seams or project-owned services; C/D/E → authored flows in
`flows.rs`; F → `Riptide.toml` program/account declarations plus bootstrap
services. Wire the provided helpers instead of re-deriving their patterns (see
[authoring-patterns.md](./authoring-patterns.md)):

- `riptide_sim::oracle::PythPriceUpdate` (+ `crash_in_place`) constructs and
  mutates the Pyth `PriceUpdateV2` bytes a program's price read consumes.
- `riptide_sim::dispatch::ThirdPartyDispatch` builds the account set for an
  actor operating on another actor's position or order; `build()` enforces
  that the actor is the sole signer and the target never signs.

Do not add OpenBook, Drift, Mango, Marinade, Whirlpool or other
protocol-specific layouts to the Engine. When external account bytes must
evolve during a run, declare the programs/accounts/snapshots generically in
`Riptide.toml` and model the mutation in project-owned services.

Generic personas stay inline in the
adapter; the sweep and flows in the crate drive them. Each flow, every persona
draws one action at random in proportion to its `action_weights`, from the
seed, so `contribute = 3, refund = 1` contributes about three times in four.
Weight every action you want the persona to take at some point: an action at
weight 0 is never drawn. Doing nothing is drawn the same way under the key
`no_op`: `refund_offer = 1, no_op = 3` refunds in about one flow in four.
Without a `no_op` weight a persona acts nearly every flow, so give one to any
persona that should act only now and then (a maker that rarely cancels, a
whale that rarely moves). A trigger, `triggers = [{ if = "vault_a > 0", then =
"take_offer", weight_boost = 2 }]`, compares an observation with a constant
(`<`, `>` or `==`) each flow; while it holds, its response is taken outright.
Every key a trigger compares must be observed. Declare it read from an
account and the generated sim reads it, with no Rust: `[observations.vault_a]
type = "uint", from = "vault.amount"` reads the `vault` role's `amount` through
its decoder or the IDL layout. A per-actor role (`kind = "agent"`) reads the
deciding actor's own account. A role the recipe binds, per actor or shared,
reads the account that actor's own actions are sent: the one its
`[[genesis.bindings]]` give the slot, else the export. Bind a shared role's
slot for every actor whose trigger reads it: `generate` warns about actors
left reading the export, which may be another actor's account. When an actor's
actions are sent two different accounts for the role, the observation is
unavailable, and `generate` names them. While an account does not exist (never
created, or closed) its observation is unavailable and no trigger on it
fires; add `missing = "zero"` when a missing account means 0, as a token
balance does.
Numeric `[observations.auto]` fields (`"offer.token_b_wanted_amount"`) are
read the same way. A key that no account holds (a price, a ratio) is added
with `.observe(..)` in `observe` in `flows.rs`; a missing key fails the flow
and names it. `generate` refuses a `from` field no layout places.
The order personas act in within a flow is drawn from the seed too, so
whoever reaches a contested offer or position first changes from seed to seed.
A persona action whose account is already gone (an offer taken, a position
closed) is skipped and counted in the `persona_actions_skipped` metric rather
than failing the iteration. Any other action is sent, and a refusal is
recorded with what refused it. When an action makes no sense without an account
the program would refuse it for lacking (a repay with no open position), list
that account on the instruction entry: `repay = { action = "repay", amount =
"amount", requires = ["position"] }`. Then the action is a skip naming it
rather than a refusal, and refusals stay the program's own decisions. Read
`data.ticks` from `sim debug` to check the mix you get. Do not write fixture `manifest.json`, `policies.json`,
or `.riptide/personas/` in user repos.

`riptide sim generate` wires the family's Floor Invariants into
`semantics.rs` from the adapter's `[semantics].class`; `invariants.rs` and
`violations.rs` call it first, then run your own. A `[semantics]` block added
after you wrote your invariants reaches the sim on the next generate,
and lists them under `data.floor_invariants` with whether each is `wired`
(see [family-library.md](./family-library.md)). Keep every one. To fit one to
the program's units, declare a `[[semantics.invariants]]` entry with its ID as
`name`; never delete or rename it.

An invariant is judged once, after the iteration's flows, unless it says
`check = "every_step"`: then it is also judged right after each flow and again
after each service that step runs, so a break one service makes and the next
repairs is still seen, named by the service it followed. The checks are cheap:
on the escrow sim, two invariants judged after each of 14,400 flow steps added
85 ms to the sweep, so cost is no reason to leave a property end-only. Use that for a property that must hold throughout, such as
solvency, which a flow can break and a later one repair before the end. A
breach is recorded with its step and the run goes on, so the iteration's
`invariant_steps` shows the breach and any recovery; the iteration still
fails. At a step, a token account (`decoder = "spl_token_account"`) that does
not exist holds zero, as a closed vault does; any other account that does not
exist makes the invariants reading it `unavailable` there. Set a role's
`missing = "zero"` or `"unavailable"` to say otherwise; it then applies to the
end check too, which otherwise reads a missing account as zero. `[semantics] floors = "every_step"`
does the same for the family's Floor Invariants; an invariant's own `check`
wins.

Each role field is read at the offset and width the account's decoder block or
the IDL gives it (Anchor 1.x `types` included); declare it at the type the
program stores (`u16` for a basis-point fee). A field neither places, such as
one after a `String` or `Vec`, is not guessed: every invariant that reads it is
left out of the sim and listed with the reason under
`data.unchecked_invariants`. Declare its offset in the account's decoder block
and generate again until that list is empty. Mark each invariant's provenance: `floor`
for the family's Floor Invariants, `agent` for anything added on top.

Declare the sweep and the evidence-honesty blocks in `.riptide/sim/Riptide.toml`.
`riptide sim run` reads `[sim.sweep]` and runs one iteration per (value, seed
replicate). There is no `--sweep` flag and no campaign TOML — the sweep lives in `Riptide.toml`.
Size it to the Depth in [SKILL.md](./SKILL.md).

```toml
[sim.sweep]                      # the exogenous stress axis
name = "collateral_price_drop_bps"
values = [0, 1000, 2000, 3000, 4000, 5000, 6000]
seeds_per_value = 4
control = "market"               # who sets it: protocol, market or adversary

[sim.positive_control]           # the known-correct baseline coordinate
value = 0                        # usually axis value 0

[sim.lifecycle]                  # core flows that must execute on-chain
required_flows = ["create_lend_offer", "accept_lend_offer", "liquidate_loan"]
```

Declare `control` on every axis. It decides what the Engine may recommend: a
`protocol` axis (a fee, a cap, a liquidation threshold) has a region operators
can keep the protocol inside; a `market` axis (a price move) and an
`adversary` axis (a donation, a sandwich size, an attacker's deposit) do not.
When an invariant fires along an `adversary` axis the derived verdict is
`needs_fix`, never tuning: the attacker picks the value. In a multi-axis
sweep, set `control` in each `[[sim.sweep.axes]]` entry.

These blocks are load-bearing: `riptide sim run` warns when the positive
control or lifecycle checks fail, and `riptide assess` blocks the Engine Output
until they pass. In `flows.rs`, read the swept coordinate with
`world.sweep_value("<axis>")`, echo it with `world.record_parameter`, record
the deciding signal with `world.record_metric`, and fire the deciding
invariant with `world.record_invariant_fire` when the metric crosses the
stated risk line.
