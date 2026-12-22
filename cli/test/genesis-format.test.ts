// A format-2 adapter carries a `[genesis]` recipe and spells its state table
// `[state]`; the recipe's references, names and exports are checked when the
// adapter loads, each problem naming where it is.
import test from "node:test";
import assert from "node:assert/strict";

import { validateAdapter } from "../src/schemas/adapter.js";
import { tokenSwap } from "./token-swap-recipe.js";

function problemsOf(raw: unknown): string[] {
  try {
    validateAdapter(raw, "swap.toml");
    return [];
  } catch (error) {
    const message = (error as Error).message;
    return message.includes("\n  - ") ? message.split("\n  - ").slice(1) : [message.replace(/^swap\.toml: /, "")];
  }
}

test("the token-swap walk-through loads, with [state] read as the state table", () => {
  const adapter = validateAdapter(tokenSwap(), "swap.toml");
  assert.equal(adapter.format, 2);
  assert.deepEqual(adapter.state_mapping, { "pool.amm": "pool_amm" });
  assert.equal(adapter.genesis?.steps.length, 3);
  assert.equal(adapter.genesis?.fixtures[0]?.kind, "mint");
});

test("a format-2 adapter that maps no state can leave [state] out", () => {
  const { state: _state, ...noState } = tokenSwap();
  assert.deepEqual(validateAdapter(noState, "swap.toml").state_mapping, {});
});

test("each format's spelling is refused in the other, so neither Engine misreads an adapter", () => {
  const both = { ...tokenSwap(), state_mapping: { "pool.amm": "pool_amm" } };
  assert.throws(() => validateAdapter(both, "swap.toml"), /`state_mapping`: a format-2 adapter spells this table `\[state\]`/);

  const { format: _format, ...formatOne } = tokenSwap();
  assert.throws(() => validateAdapter(formatOne, "swap.toml"), /`genesis`: a recipe needs `format = 2`/);

  const { format: _f, genesis: _g, ...stateOnly } = tokenSwap();
  assert.throws(() => validateAdapter(stateOnly, "swap.toml"), /`\[state\]` is the format-2 spelling; add `format = 2`, or rename it `\[state_mapping\]`/);
});

test("every recipe mistake is named where it is, in one pass", () => {
  const raw = tokenSwap();
  const genesis = raw.genesis as Record<string, Array<Record<string, unknown>>>;
  genesis.actors!.push({ id: "eve", persona: "whale" });
  genesis.fixtures!.push({ id: "bad_ata", kind: "token_account", mint: "@usdc_ata", ata: true, owner: "$actor" });
  const [amm, pool, seed] = genesis.steps! as Array<Record<string, unknown>>;
  amm!.accounts = { admin: "admin", pool: "@pool.pool" };
  pool!.signers = { payer: "@usdc" };
  pool!.accounts = { amm: "@amm.amm", mint_a: "@usdc_ata", mint_b: "@sol" };
  seed!.args_for = { eve: { amount_a: 1 } };
  seed!.args = { amount_a: { ref: "pool_id" }, amount_b: { gen: "pubkey", name: "amm_id" } };
  (raw.accounts as Record<string, unknown>).pool = { kind: "shared", space: 128, address: "UPxp2moQFWsGqfFd3ynqG2W9mj9CTjH68NN2bYUAqV1" };
  genesis.exports![2]!.per_actor = false;

  assert.deepEqual(problemsOf(raw), [
    "genesis.actors[3]: actor `eve` is declared twice",
    "genesis.actors[3]: persona `whale` is not under [personas] (it has `lp`, `trader`)",
    "genesis.fixtures[4] (`bad_ata`).mint: `@usdc_ata` is not `@<mint fixture>` declared above",
    "genesis.fixtures[4] (`bad_ata`).owner: `$actor` is only meaningful in a step or fixture with for_each",
    "genesis.steps[0] (`amm`).accounts.pool: `@pool` is not a fixture or an earlier step",
    "genesis.steps[1] (`pool`).signers.payer: `@usdc` is not an identity: use `admin`, an actor id, `$actor` or `fresh:<name>`; a signer must be one of these, as only they have keypairs",
    "genesis.steps[1] (`pool`).accounts.mint_a: `usdc_ata` is one per actor (ana, ben, eve); write `usdc_ata[<actor>]`",
    "genesis.steps[2] (`seed`).args_for.eve: `eve` is not in this step's for_each",
    "genesis.steps[2] (`seed`).args.amount_a: `{ ref = \"pool_id\" }` names no generated value of an earlier step",
    "genesis.steps[2] (`seed`).args.amount_b: generated value `amm_id` is already defined",
    "genesis.exports[1].role: [accounts].pool pins an address, so the recipe cannot supply it",
    "genesis.exports[2].from: `$actor` needs `per_actor = true`"
  ]);
});
