// A drafted recipe is a start the agent finishes: with only its placeholders
// filled it either compiles or fails on exactly what its decisions name.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { validateAdapter } from "../src/schemas/adapter.js";
import { GenericIdlSchema } from "../src/sim/idl.js";
import { draftRecipe } from "../src/sim/draft-recipe.js";
import { recipeIdlProblems } from "../src/sim/recipe-idl.js";
import { compileRecipe } from "../src/sim/render-genesis.js";
import { parseToml } from "../src/toml.js";
import { runSimDraftRecipe } from "../src/commands/sim.js";

const FIXTURES = path.resolve(process.cwd(), "..", "fixtures");

/** The fixture's adapter with its hand-written recipe removed, the draft for it, and the draft compiled with placeholders filled. */
function drafted(name: string, idlFile: string) {
  const file = path.join(FIXTURES, "recipes", name, "adapter.toml");
  const raw = parseToml(readFileSync(file, "utf8"), file) as Record<string, unknown>;
  delete raw.genesis;
  const idl = GenericIdlSchema.parse(JSON.parse(readFileSync(path.join(FIXTURES, "idls", `${idlFile}.json`), "utf8")));
  const draft = draftRecipe(validateAdapter(raw, file), idl);
  raw.genesis = (parseToml(draft.toml.replace(/"<decide: [^"]*>"/g, "7"), "draft") as Record<string, unknown>).genesis;
  const adapter = validateAdapter(raw, file);
  const idlProblems = recipeIdlProblems(adapter.genesis!, adapter.instructions, idl);
  const problems = idlProblems.length > 0 ? idlProblems : compileRecipe(adapter, idl).problems;
  return { draft, problems };
}

test("the token-swap draft orders create_amm before create_pool and compiles once its fee is set", () => {
  const { draft, problems } = drafted("token-swap", "swap_example");
  assert.ok(draft.toml.indexOf('instruction = "create_amm"') < draft.toml.indexOf('instruction = "create_pool"'));
  assert.match(draft.toml, /accounts = \{ amm = "@create_amm\.amm", mint_a = "@mint_a", mint_b = "@mint_b" \}/);
  assert.match(draft.toml, /fee = "<decide: u16 value>"/);
  // Decimals decide what every raw amount means, so the draft leaves them to be chosen.
  assert.match(draft.toml, /id = "mint_a"\nkind = "mint"\ndecimals = "<decide: decimals of the mint_a mint, 0 to 9>"/);
  const unfilled = parseToml(readFileSync(path.join(FIXTURES, "recipes", "token-swap", "adapter.toml"), "utf8"), "a") as Record<string, unknown>;
  unfilled.genesis = (parseToml(draft.toml, "draft") as Record<string, unknown>).genesis;
  assert.throws(() => validateAdapter(unfilled, "adapter.toml"), /decimals/);
  assert.match(draft.toml, /role = "pool_authority"\nfrom = "@create_pool\.pool_authority"/);
  assert.ok(draft.decisions.includes("set `create_amm`'s `fee` (u16): the IDL does not say what value tick 0 needs"));
  assert.deepEqual(problems, []);
});

test("the escrow and fundraiser drafts fail only on what their decisions name", () => {
  const escrow = drafted("escrow", "escrow");
  assert.deepEqual(escrow.problems, [
    "genesis.exports: a semantic check reads [accounts].maker_token_account_a for every actor, so export it with per_actor = true"
  ]);
  assert.ok(escrow.draft.decisions.some((decision) => decision.startsWith("[accounts].maker_token_account_a is per actor")));
  // make_offer moves the maker's tokens into the vault, from an account the draft does not fund.
  assert.ok(
    escrow.draft.decisions.includes(
      "`make_offer` uses `maker_token_account_a`, derived from its signer `maker`: if the step spends tokens from it, add a funded token_account fixture owned by that signer"
    )
  );

  // The IDL lists a PDA as writable whether an instruction creates it or changes it.
  assert.ok(escrow.draft.decisions.some((decision) => /`offer`.* may be created by `make_offer`/.test(decision)), escrow.draft.decisions.join("\n"));

  const fundraiser = drafted("fundraiser", "fundraiser");
  assert.deepEqual(fundraiser.problems, [
    "genesis.exports: an action reads [accounts].maker, but no export or binding gives it to any actor; export it, or bind it per actor under [[genesis.bindings]]",
    "genesis.exports: a semantic check reads [accounts].contributor_ata for every actor, so export it with per_actor = true"
  ]);
  assert.ok(fundraiser.draft.decisions.some((decision) => decision.startsWith("[accounts].maker: no drafted step creates it")));
  assert.ok(fundraiser.draft.decisions.some((decision) => decision.startsWith("[accounts].contributor_ata is per actor")));
});

test("sim draft-recipe --json returns the draft, its decisions and the next step", async () => {
  let stdout = "";
  const exitCode = await runSimDraftRecipe(
    { adapter: path.join(FIXTURES, "recipes", "fundraiser", "adapter.toml"), json: true },
    { cwd: FIXTURES, stdoutWrite: (chunk) => (stdout += chunk), stderrWrite: () => {} }
  );
  assert.equal(exitCode, 0, stdout);
  const envelope = JSON.parse(stdout) as {
    ok: boolean;
    data: { adapter: string; has_recipe: boolean; recipe: string; decisions: string[]; next: string };
  };
  assert.equal(envelope.ok, true);
  assert.equal(envelope.data.adapter, "recipes/fundraiser/adapter.toml");
  assert.equal(envelope.data.has_recipe, true, "the fixture already carries a recipe; the draft does not touch it");
  assert.match(envelope.data.recipe, /\[\[genesis\.steps\]\]\nid = "initialize"/);
  assert.ok(envelope.data.decisions.length > 0);
  assert.match(envelope.data.next, /^fill every `<decide: \.\.\.>` in the recipe, append it to recipes\/fundraiser\/adapter\.toml/);
});
