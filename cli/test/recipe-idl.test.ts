// A [genesis] recipe checked against the program's IDL, before any file is
// written: every signer seat bound exactly, only the instruction's own
// accounts and args, every arg given a value its type holds.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { validateAdapter } from "../src/schemas/adapter.js";
import { GenericIdlSchema } from "../src/sim/idl.js";
import { recipeIdlProblems } from "../src/sim/recipe-idl.js";
import { tokenSwap } from "./token-swap-recipe.js";

const IDL = GenericIdlSchema.parse(
  JSON.parse(readFileSync(path.resolve(process.cwd(), "..", "fixtures", "idls", "swap_example.json"), "utf8"))
);

function problems(raw: Record<string, unknown>): string[] {
  const adapter = validateAdapter(raw, "swap.toml");
  return recipeIdlProblems(adapter.genesis!, adapter.instructions, IDL);
}

function steps(raw: Record<string, unknown>): Array<Record<string, unknown>> {
  return (raw.genesis as { steps: Array<Record<string, unknown>> }).steps;
}

test("the token-swap walk-through matches the program's IDL", () => {
  assert.deepEqual(problems(tokenSwap()), []);
});

test("a signer seat left unbound or bound twice over is named, never filled in", () => {
  const raw = tokenSwap();
  const [amm, pool, seed] = steps(raw);
  amm!.signers = {};
  amm!.accounts = { admin: "admin", payer: "admin" };
  pool!.signers = { payer: "admin", amm: "admin" };
  seed!.signers = { depositor: "$actor" };
  assert.deepEqual(problems(raw), [
    "genesis.steps[0] (`amm`).signers: signer seat `payer` is not bound; every seat is bound, nothing is filled in",
    "genesis.steps[0] (`amm`).accounts.payer: `payer` signs `create_amm`; bind it under signers",
    "genesis.steps[1] (`pool`).signers.amm: `amm` is not a signer of `create_pool`; bind it under accounts",
    "genesis.steps[2] (`seed`).signers: signer seat `payer` is not bound; every seat is bound, nothing is filled in"
  ]);
});

test("unknown names, missing args and values the IDL type cannot hold are named", () => {
  const raw = tokenSwap();
  const [amm, pool, seed] = steps(raw);
  amm!.instruction = "create_amm";
  amm!.args = { id: { gen: "u64", name: "amm_id" }, fee: 70_000 };
  pool!.accounts = { amm: "@amm.amm", mint_a: "@usdc", mint_b: "@sol", mint_c: "@sol" };
  pool!.expect = [{ account: "@pool.vault_a", owner: "token" }];
  seed!.args = { amount_a: 1_000_000_000 };
  seed!.args_for = { ben: { amount_a: 10_000_000_000, amount_b: -1 } };
  (raw.genesis as { exports: Array<Record<string, unknown>> }).exports[0]!.from = "@amm.pool";
  assert.deepEqual(problems(raw), [
    "genesis.steps[0] (`amm`).args.id: a generated u64 does not fit the IDL type pubkey; use `gen = \"pubkey\"`",
    "genesis.steps[0] (`amm`).args.fee: 70000 does not fit u16 (0 to 65535)",
    "genesis.steps[1] (`pool`).accounts.mint_c: `create_pool` has no account `mint_c` (it has amm, pool, pool_authority, mint_liquidity, mint_a, mint_b, pool_account_a, pool_account_b, payer, token_program, associated_token_program, system_program)",
    "genesis.steps[1] (`pool`).expect[0].account: `create_pool` has no account `vault_a` (it has amm, pool, pool_authority, mint_liquidity, mint_a, mint_b, pool_account_a, pool_account_b, payer, token_program, associated_token_program, system_program)",
    "genesis.steps[2] (`seed`).args_for.ben.amount_b: -1 does not fit u64 (0 to 18446744073709551615)",
    "genesis.steps[2] (`seed`).args: `amount_b` is not given for ana; the recipe sets every arg",
    "genesis.exports[0].from: `create_amm` has no account `pool` (it has amm, admin, payer, system_program)"
  ]);
});

test("a binding cannot sign for the acting actor", () => {
  const raw = tokenSwap();
  (raw.genesis as { bindings: unknown[] }).bindings = [
    { actor: "eve", instruction: "swap_exact_tokens_for_tokens", accounts: { trader: "ana" } }
  ];
  assert.deepEqual(problems(raw), [
    "genesis.bindings[0].accounts.trader: `trader` is a signer seat of `swap_exact_tokens_for_tokens`, which the acting actor fills; a binding cannot sign for it"
  ]);
});

test("a swept value gives only an unsigned integer arg", () => {
  const raw = tokenSwap();
  const [amm] = steps(raw);
  amm!.args = { id: { sweep: "pool_id", default: 1 }, fee: { sweep: "fee_bps", default: 30 } };
  assert.deepEqual(problems(raw), [
    "genesis.steps[0] (`amm`).args.id: a swept value is an unsigned integer, so it cannot give the IDL type pubkey"
  ]);
});
