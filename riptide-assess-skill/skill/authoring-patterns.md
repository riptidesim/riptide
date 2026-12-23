# Authoring patterns (guided sim)

The library code to wire while filling the setup seams and authoring the sweep,
once the A–F triggers tell you which patterns the protocol needs.

When triggers fire, the hard-won parts are already library code. Wire these
instead of re-deriving them.

**Instruction accounts from the IDL.** For each instruction, `src/types.rs`
gives its builder a `resolve` method and a
`<Instruction>Free` struct holding only the accounts the IDL cannot derive (the
signer, the pool you pick). `resolve` fills the rest from the IDL's fixed
addresses, PDA seeds and `has_one` relations. Read a derived address back by
name with `resolved_accounts()`, never by position in the instruction's
account list. The generated executor in `executor.rs` already builds every mapped
instruction this way; a `TODO(account)` marks only a `Free` field it could not
fill:

```rust
let deposit = types::deposit_liquidity(program_id)
    .args(DepositLiquidityInstructionData { amount_a, amount_b })
    .resolve(&sim.world, DepositLiquidityFree { pool, depositor, payer: depositor })?;
let vault_a = deposit.resolved_accounts()?.pool_account_a.pubkey;
sim.world.transaction().instruction(deposit.instruction()).signer(depositor).actor("lp").label("deposit_liquidity").send()?;
```

`.actor("lp")` names who the transaction is sent as. A persona's actions are
sent as its id already; tag the transactions you send yourself (in `init` or a
flow) with the actor name the Assessment's Coverage will use, because
`riptide validate` counts an actor as exercised only when a successful
transaction was sent as it. In `init`, add `.exact_signers()` (and
`.fee_payer(depositor)` when the actor, not admin, pays the fee): the
transaction is then signed by exactly the signers you name, and one an
instruction needs but you did not name is an error, instead of being signed by
whichever registered keypair matches. Set the args before `resolve` (seeds may read them). An account whose
derivation `resolve` cannot reproduce exactly is a field of the `Free` struct
rather than a guess. An instruction with nested account groups gets no
`resolve`: set its accounts with `.accounts(...)`.

**Tick-0 setup from the setup gaps.** `riptide sim generate` reads the Anchor
source next to the IDL, so each setup gap says how its account comes to exist:

- An instruction the adapter does not map creates it (a pool, a vault): call
  that instruction in `init`, built with its `resolve`, so the program writes
  its own data. Never allocate a program data account by hand that an
  instruction creates: the program's own create then fails.
- A data account a mapped instruction creates (`init_if_needed`) is no gap: the
  program creates it on first use.
- A token mint or token account: make it with the runtime's SPL helpers, never
  with hand-rolled bytes. Token accounts are gaps even when the program creates
  them, since it creates them empty and a persona needs a balance to move:

```rust
let mint = sim.world.spl_mint(Pubkey::new_unique(), mint_authority, 0, 6)?;
// Writes the account at the address the program and `resolve` derive.
let ata = sim.world.spl_associated_token_account(actor, mint, 1_000_000_000)?;
```

**Oracle-account construction (Trigger B).** Use
`riptide_sim::oracle::PythPriceUpdate` to build the Pyth `PriceUpdateV2` account
a program's `get_price_no_older_than(...)` reads. The builder owns the full
134-byte layout verified against `pyth-solana-receiver-sdk` — never hand-roll
those bytes:

```rust
use riptide_sim::oracle::{crash_in_place, PythPriceUpdate};

let mut update = PythPriceUpdate::new(FEED_ID, INITIAL_PRICE, -8, base_ts);
update.install(&mut sim.world, price_update_key)?;
// Later, mid-lifecycle: the crash (the swept stress), re-stamped fresh so the
// program's freshness window is isolated from the price move.
crash_in_place(&mut sim.world, &price_update_key, crashed_price, now)?;
```

For non-Pyth attestors (custom NAV attestations, Switchboard), follow the same
shape — a deterministic byte builder in your sim's `services/` with a
`set`/`crash` mutator — rather than scattering offsets through flows.

**Third-party-actor dispatch (Trigger C).** Use
`riptide_sim::dispatch::ThirdPartyDispatch` for any instruction where one actor
signs and operates on another actor's position/order. Push accounts in IDL
order; `build()` rejects the three recurring hand-roll bugs (target marked
signer, actor never signing, a stray third signer):

```rust
use riptide_sim::dispatch::ThirdPartyDispatch;

let mut dispatch = ThirdPartyDispatch::new(liquidator, position_owner);
dispatch
    .shared(protocol_state, false)
    .target_account(position_pda, true)   // owner's position; never signs
    .actor_account(liquidator_ata, true)  // receives seized collateral
    .actor_signer(true);                  // the sole signer
let (metas, signer) = dispatch.build_with_signer()?;
```

**The sweep + control + invariant scaffold.** A guided sim destined for a
risk-surface assessment declares these blocks in `.riptide/sim/Riptide.toml`:

```toml
[sim.sweep]                      # the exogenous stress axis
name = "collateral_price_drop_bps"
values = [0, 1000, 2000, 3000, 4000, 5000, 6000]
seeds_per_value = 4
control = "market"               # who sets it: protocol, market or adversary

[sim.positive_control]           # the known-correct baseline coordinate
value = 0                        # parameter defaults to the sweep name

[sim.lifecycle]                  # core flows that must execute on-chain
required_flows = ["create_lend_offer", "accept_lend_offer", "liquidate_loan"]

[sim.cartography]                # surface metadata
class = "lending.v1"
risk_objective = "<one-sentence risk objective with scope boundaries>"
```

In `flows.rs`, read the swept coordinate with `world.sweep_value("<axis>")`,
echo it with `world.record_parameter`, record the deciding signal with
`world.record_metric`, and fire the deciding invariant with
`world.record_invariant_fire` when the metric crosses the stated risk line — the
playbook entry names the metric, the trap, and the line. Author negative
controls (a healthy-state action that must reject) with the transaction
builder's `expect_error()`, so a rejection is asserted, not silently tolerated.

For the deep per-archetype worst-case archetypes (worst case to hunt, axis to
sweep, deciding invariant, signal trap, honest framing), see
[worst-case-playbook.md](./worst-case-playbook.md).
