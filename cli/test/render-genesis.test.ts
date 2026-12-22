// The recipe compiler names what the generated sim would read but the recipe
// does not supply, instead of a sim that panics on a missing address.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { validateAdapter } from "../src/schemas/adapter.js";
import { GenericIdlSchema } from "../src/sim/idl.js";
import { compileRecipe, plainDecimal } from "../src/sim/render-genesis.js";
import { renderExecutor } from "../src/sim/render-flows.js";
import { renderMain } from "../src/sim/render-main.js";
import { parseToml } from "../src/toml.js";
import { recipeIdlProblems } from "../src/sim/recipe-idl.js";

const FIXTURES = path.resolve(process.cwd(), "..", "fixtures");
const IDL = GenericIdlSchema.parse(JSON.parse(readFileSync(path.join(FIXTURES, "idls", "swap_example.json"), "utf8")));
const ADAPTER = path.join(FIXTURES, "recipes", "token-swap", "adapter.toml");

function recipe(change?: (raw: { genesis: Record<string, Array<Record<string, unknown>>> }) => void) {
  const raw = parseToml(readFileSync(ADAPTER, "utf8"), ADAPTER) as { genesis: Record<string, Array<Record<string, unknown>>> };
  change?.(raw);
  return compileRecipe(validateAdapter(raw, ADAPTER), IDL);
}

test("the token-swap recipe compiles", () => {
  const compiled = recipe();
  assert.deepEqual(compiled.problems, []);
  assert.match(compiled.genesisRs!, /sim\.accounts\.pool_account_a\.insert\("pool_account_a", step_pool_pool_account_a\);/);
});

test("an account the semantic checks read and no export supplies is named", () => {
  // The run this caught panicked on `riptide sim address \`pool_account_a\` is missing`.
  const compiled = recipe((raw) => {
    raw.genesis.exports = raw.genesis.exports!.filter((entry) => entry.role !== "pool_account_a");
  });
  assert.deepEqual(compiled.problems, [
    "genesis.exports: a semantic check reads [accounts].pool_account_a, so export it from the step or fixture that creates it"
  ]);
});

test("a free account the recipe leaves unbound is named", () => {
  const compiled = recipe((raw) => {
    const pool = raw.genesis.steps![1]!;
    pool.accounts = { amm: "@amm.amm", mint_a: "@usdc" };
  });
  assert.deepEqual(compiled.problems, [
    "genesis.steps[1] (`pool`).accounts: `mint_b` of `create_pool` cannot be derived from the IDL; bind it under accounts"
  ]);
});

const ESCROW_IDL = GenericIdlSchema.parse(JSON.parse(readFileSync(path.join(FIXTURES, "idls", "escrow.json"), "utf8")));
const ESCROW = path.join(FIXTURES, "recipes", "escrow", "adapter.toml");

function escrow(change?: (raw: { genesis: Record<string, Array<Record<string, unknown>>> }) => void) {
  const raw = parseToml(readFileSync(ESCROW, "utf8"), ESCROW) as { genesis: Record<string, Array<Record<string, unknown>>> };
  change?.(raw);
  const adapter = validateAdapter(raw, ESCROW);
  return { adapter, compiled: compileRecipe(adapter, ESCROW_IDL) };
}

test("each taker's take_offer is sent against the offer the recipe binds for them", () => {
  const { adapter, compiled } = escrow();
  assert.deepEqual(compiled.problems, []);
  // Genesis records Ben's binding to Ana's offer, and the executor reads it ahead of any export.
  assert.match(compiled.genesisRs!, /sim\.bindings\.bind\(actor_ben, "ben", "take_offer", "offer", step_offer_ana_offer\);/);
  assert.match(compiled.genesisRs!, /sim\.bindings\.bind\(actor_ben, "ben", "take_offer", "maker", actor_ana\);/);
  // make_offer leaves token_program free; the recipe fills in the token program, as actions do.
  assert.match(compiled.genesisRs!, /token_program: Pubkey::from_str\("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"\)/);
  const executor = renderExecutor(adapter, ESCROW_IDL);
  assert.match(executor, /offer: match self\.bindings\.get\(actor, "take_offer", "offer"\) \{\s+Some\(bound\) => bound,\s+None => self\.offer\.ok_or_else\(\|\| riptide_sim::AccountUnassigned::error\("take_offer", "offer"\)\)\?,/);
  // `maker` and `vault` are derived from the offer, so the bound ones are checked against it.
  assert.match(executor, /self\.bindings\.check_derived\(actor, "take_offer", "maker", &builder\.resolved_accounts\(\)\?\.maker\.pubkey\)\?;/);
  assert.match(executor, /self\.bindings\.check_derived\(actor, "take_offer", "vault", &builder\.resolved_accounts\(\)\?\.vault\.pubkey\)\?;/);
  // Nothing exports `offer`: an actor without a binding skips, naming it, instead of a panic.
  assert.match(executor, /offer: sim\.accounts\.offer\.try_get\("offer"\),/);
  // Setup builds every bound action once without sending, so a contradicting binding fails setup.
  assert.match(executor, /check\(\s+executor\.build_take_offer\(&sim\.world, &sim\.actors\[2\], 0\.0\),\s+"ben",\s+"take_offer",\s+\)\?;/);
  const main = renderMain(adapter, { adapterPath: ESCROW, programSoPath: "escrow.so", recipe: true, checkBindings: true });
  assert.match(main, /genesis::run\(self\)\?;\s+flows::after_genesis\(self\)\?;\s+executor::check_bindings\(self\)/);
});

test("an action account that no export or binding gives to any actor is refused", () => {
  const { compiled } = escrow((raw) => {
    raw.genesis.bindings = [];
  });
  assert.deepEqual(compiled.problems, [
    "genesis.exports: an action reads [accounts].offer, but no export or binding gives it to any actor; export it, or bind it per actor under [[genesis.bindings]]"
  ]);
});

test("the fundraiser recipe names the maker refund cannot derive, and leaves the first contribution to the program", () => {
  const idl = GenericIdlSchema.parse(JSON.parse(readFileSync(path.join(FIXTURES, "idls", "fundraiser.json"), "utf8")));
  const file = path.join(FIXTURES, "recipes", "fundraiser", "adapter.toml");
  const adapter = validateAdapter(parseToml(readFileSync(file, "utf8"), file), file);
  const compiled = compileRecipe(adapter, idl);
  assert.deepEqual(compiled.problems, []);
  assert.match(compiled.genesisRs!, /sim\.bindings\.bind\(actor_ana, "ana", "refund", "maker", actor_mia\);/);
  const executor = renderExecutor(adapter, idl);
  // contribute creates the contributor's record on first use, so nothing makes it required.
  const contribute = executor.slice(executor.indexOf("fn build_contribute("), executor.indexOf("fn exec_contribute("));
  assert.doesNotMatch(contribute, /require_account/);
  assert.match(executor, /maker: match self\.bindings\.get\(actor, "refund", "maker"\)/);
});

test("a recipe amount the sweep sets reads the run's coordinate, and only an unsigned arg can be swept", () => {
  const { compiled } = escrow((raw) => {
    const b = raw.genesis.fixtures!.find((fixture) => fixture.id === "b_ata")!;
    b.amount = { sweep: "taker_funding_pct", scale: 20_000, default: 150 };
  });
  assert.deepEqual(compiled.problems, []);
  assert.match(
    compiled.genesisRs!,
    /spl_associated_token_account\(actor_ben, fixture_b, riptide_sim::genesis::swept::<u64>\(&sim\.world, "taker_funding_pct", "20000", "150", Some\("fixture b_ata\[ben\] amount"\)\)\?\)\?;/
  );

  const { adapter } = escrow((raw) => {
    const offer = raw.genesis.steps!.find((step) => step.id === "offer")!;
    (offer.args as Record<string, unknown>).token_b_wanted_amount = { sweep: "wanted", default: 2_000_000 };
  });
  assert.deepEqual(recipeIdlProblems(adapter.genesis!, adapter.instructions, ESCROW_IDL), []);
  assert.match(compileRecipe(adapter, ESCROW_IDL).genesisRs!, /token_b_wanted_amount: riptide_sim::genesis::swept::<u64>\(&sim\.world, "wanted", "1", "2000000", Some\("step offer\[ana\] arg token_b_wanted_amount"\)\)\?/);
});

test("a swept scale reaches the runtime as the decimal written, never in exponent form", () => {
  assert.deepEqual(
    [20_000, 0.29, 0.01, 1e21, 1e-7, 1.5e-7, 0].map(plainDecimal),
    ["20000", "0.29", "0.01", "1000000000000000000000", "0.0000001", "0.00000015", "0"]
  );
});
