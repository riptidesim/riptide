// The recipe compiler names what the generated sim would read but the recipe
// does not supply, instead of a sim that panics on a missing address.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { validateAdapter } from "../src/schemas/adapter.js";
import { GenericIdlSchema } from "../src/sim/idl.js";
import { compileRecipe } from "../src/sim/render-genesis.js";
import { parseToml } from "../src/toml.js";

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
    "genesis.exports: the sim reads [accounts].pool_account_a (an action or a semantic check), so export it from the step or fixture that creates it"
  ]);
});

test("a free account the recipe leaves unbound and bindings it cannot build yet are named", () => {
  const compiled = recipe((raw) => {
    const pool = raw.genesis.steps![1]!;
    pool.accounts = { amm: "@amm.amm", mint_a: "@usdc" };
    raw.genesis.bindings = [{ actor: "eve", instruction: "swap_exact_tokens_for_tokens", accounts: { pool: "@pool.pool" } }];
  });
  assert.deepEqual(compiled.problems, [
    "genesis.bindings: per-actor bindings are checked but not built into a sim yet; export the accounts instead",
    "genesis.steps[1] (`pool`).accounts: `mint_b` of `create_pool` cannot be derived from the IDL; bind it under accounts"
  ]);
});
