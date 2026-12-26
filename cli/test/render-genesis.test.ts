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

// create_amm's fee as a struct: a swept field, an enum, a fixed array and a vec.
const STRUCT_IDL = GenericIdlSchema.parse({
  ...JSON.parse(readFileSync(path.join(FIXTURES, "idls", "swap_example.json"), "utf8")),
  instructions: JSON.parse(readFileSync(path.join(FIXTURES, "idls", "swap_example.json"), "utf8")).instructions.map(
    (instruction: { name: string; args: Array<{ name: string; type: unknown }> }) =>
      instruction.name === "create_amm"
        ? { ...instruction, args: [instruction.args[0], { name: "fee", type: { defined: { name: "FeeConfig" } } }] }
        : instruction
  ),
  types: [
    ...JSON.parse(readFileSync(path.join(FIXTURES, "idls", "swap_example.json"), "utf8")).types,
    {
      name: "FeeConfig",
      type: {
        kind: "struct",
        fields: [
          { name: "bps", type: "u16" },
          { name: "mode", type: { defined: { name: "FeeMode" } } },
          { name: "tiers", type: { array: ["u16", 2] } },
          { name: "caps", type: { vec: "u64" } }
        ]
      }
    },
    { name: "FeeMode", type: { kind: "enum", variants: [{ name: "Flat" }, { name: "Tiered" }, { name: "Custom", fields: ["u8"] }] } }
  ]
});

function structAdapter(fee: unknown) {
  const raw = parseToml(readFileSync(ADAPTER, "utf8"), ADAPTER) as { genesis: Record<string, Array<Record<string, unknown>>> };
  (raw.genesis.steps![0]!.args as Record<string, unknown>).fee = fee;
  return validateAdapter(raw, ADAPTER);
}

function structRecipe(fee: unknown) {
  return compileRecipe(structAdapter(fee), STRUCT_IDL);
}

/** What `sim generate` checks before it compiles the recipe. */
function structProblems(fee: unknown) {
  const adapter = structAdapter(fee);
  return recipeIdlProblems(adapter.genesis!, adapter.instructions, STRUCT_IDL);
}

test("a struct arg is given as a table of its fields and built as the IDL's struct", () => {
  const compiled = structRecipe({ bps: { sweep: "fee_bps", default: 30 }, mode: "Tiered", tiers: [10, 20], caps: [1, 2, 3] });
  assert.deepEqual(compiled.problems, []);
  assert.ok(
    compiled.genesisRs!.includes(
      'fee: crate::types::FeeConfig { bps: riptide_sim::genesis::swept::<u16>(&sim.world, "fee_bps", "1", "30", Some("step amm arg fee.bps"))?, ' +
        "mode: crate::types::FeeMode::Tiered, tiers: [10_u16, 20_u16], caps: vec![1_u64, 2_u64, 3_u64] }"
    ),
    compiled.genesisRs!
  );
});

test("a struct arg that leaves out, misnames or mistypes a field is refused field by field", () => {
  assert.deepEqual(structProblems({ bps: "x", tiers: [1, 2, 3], caps: 4, extra: 1, mode: "Custom" }), [
    'genesis.steps[0] (`amm`).args.fee.bps: is "x", not an integer (write one above 9007199254740991 as a decimal string)',
    "genesis.steps[0] (`amm`).args.fee.mode: variant `Custom` of `FeeMode` carries fields, which a recipe cannot give yet",
    "genesis.steps[0] (`amm`).args.fee.tiers: has 3 entries; the IDL type holds exactly 2",
    "genesis.steps[0] (`amm`).args.fee.caps: is 4, not a list",
    "genesis.steps[0] (`amm`).args.fee.extra: `FeeConfig` has no field `extra` (it has `bps`, `mode`, `tiers`, `caps`)"
  ]);
  assert.deepEqual(structProblems(30), [
    "genesis.steps[0] (`amm`).args.fee: is 30, but `FeeConfig` is a struct: give a table of its fields (`bps`, `mode`, `tiers`, `caps`)"
  ]);
});

test("two recipe things whose Rust names read alike get distinct locals", () => {
  // `usdc_ata` for Ben and a shared fixture `usdc_ata_ben` both read `fixture_usdc_ata_ben`.
  const compiled = recipe((raw) => {
    raw.genesis.fixtures!.push({ id: "usdc_ata_ben", kind: "token_account", mint: "@usdc", owner: "ben", address: "fresh:spare", amount: 7 });
  });
  assert.deepEqual(compiled.problems, []);
  const rs = compiled.genesisRs!;
  assert.match(rs, /let fixture_usdc_ata_ben = sim\.world\.spl_associated_token_account\(actor_ben, fixture_usdc, 20000000000_u64\)\?;/);
  assert.match(rs, /let fixture_usdc_ata_ben_2 = fresh_spare;\n\s*sim\.world\.spl_token_account\(fixture_usdc_ata_ben_2, fixture_usdc, actor_ben, 7_u64\)\?;/);
  assert.equal((rs.match(/let fixture_usdc_ata_ben = /g) ?? []).length, 1, "one binding per name");
});

test("a for_each that is empty or names an actor twice is refused", () => {
  const problems = (forEach: string[]) => {
    const raw = parseToml(readFileSync(ADAPTER, "utf8"), ADAPTER) as { genesis: Record<string, Array<Record<string, unknown>>> };
    raw.genesis.fixtures![2]!.for_each = forEach;
    try {
      validateAdapter(raw, ADAPTER);
      return "";
    } catch (error) {
      return String(error);
    }
  };
  assert.match(problems(["ana", "ben", "ana"]), /genesis\.fixtures\[2\] \(`usdc_ata`\)\.for_each: `ana` is listed twice/);
  assert.match(problems([]), /genesis\.fixtures\[2\] \(`usdc_ata`\)\.for_each: name at least one actor, or leave for_each out/);
});


/** The adapter problem validateAdapter throws for a changed token-swap recipe, or "" when it loads. */
function adapterProblem(change: (raw: Record<string, any>) => void): string {
  const raw = parseToml(readFileSync(ADAPTER, "utf8"), ADAPTER) as Record<string, any>;
  change(raw);
  try {
    validateAdapter(raw, ADAPTER);
    return "";
  } catch (error) {
    return String(error);
  }
}

test("a program_account fixture allocates a zeroed account of the program, sized from the IDL type", () => {
  const compiled = recipe((raw) => {
    raw.genesis.fixtures!.push(
      { id: "scratch", kind: "program_account", account: "Pool" },
      { id: "slot", kind: "program_account", account: "amm", space: 200, for_each: ["ana", "ben"] },
      { id: "signed", kind: "program_account", space: 16, address: "fresh:signed" }
    );
  });
  assert.deepEqual(compiled.problems, []);
  const rs = compiled.genesisRs!;
  // Pool: an 8-byte discriminator and three pubkeys.
  assert.match(rs, /let fixture_scratch = sim\.world\.program_account\(named_pubkey\(&seed, "fixture:program_account:scratch"\), program_id, 104usize\)\?;/);
  assert.match(rs, /let fixture_slot_ana = sim\.world\.program_account\(named_pubkey\(&seed, "fixture:program_account:slot\[ana\]"\), program_id, 200usize\)\?;/);
  assert.match(rs, /let fixture_slot_ben = sim\.world\.program_account\(named_pubkey\(&seed, "fixture:program_account:slot\[ben\]"\), program_id, 200usize\)\?;/);
  assert.match(rs, /let fixture_signed = sim\.world\.program_account\(fresh_signed, program_id, 16usize\)\?;/);
});

test("a program_account fixture with no size, an unknown type, too little space or a PDA slot is refused", () => {
  assert.match(
    adapterProblem((raw) => raw.genesis.fixtures.push({ id: "scratch", kind: "program_account" })),
    /genesis\.fixtures\[4\] \(`scratch`\): give `account = "<IDL account type>"` \(its size comes from the IDL\), `space = <bytes>`, or both/
  );
  assert.match(
    adapterProblem((raw) => raw.genesis.fixtures.push({ id: "scratch", kind: "program_account", space: 8, address: "scratch" })),
    /genesis\.fixtures\[4\] \(`scratch`\)\.address: `scratch` is not `fresh:<name>`/
  );
  const problems = (fixture: Record<string, unknown>, change?: (raw: Record<string, any>) => void) =>
    recipe((raw) => {
      raw.genesis.fixtures!.push({ id: "scratch", kind: "program_account", ...fixture });
      change?.(raw);
    }).problems;
  assert.deepEqual(problems({ account: "Vault" }), [
    "genesis.fixtures[4] (`scratch`).account: the IDL has no account type `Vault` with fields (it has `Amm`, `Pool`); name one, or give space"
  ]);
  assert.deepEqual(problems({ account: "Pool", space: 100 }), [
    "genesis.fixtures[4] (`scratch`).account: `Pool` takes 104 bytes, more than space = 100"
  ]);
  // create_amm derives `amm` from its seeds.
  const pda = problems({ account: "Amm" }, (raw) => {
    raw.genesis.steps[0].accounts = { ...raw.genesis.steps[0].accounts, amm: "@scratch" };
  });
  assert.ok(
    pda.includes(
      "genesis.steps[0] (`amm`).accounts.amm: `create_amm` derives `amm` (a PDA), but program_account `scratch` is a keypair address; leave the slot to the IDL and let the program create it"
    ),
    pda.join("\n")
  );
});

test("a program_account fixture exported to an [accounts] role with another owner is refused", () => {
  const problem = adapterProblem((raw) => {
    raw.genesis.fixtures.push({ id: "scratch", kind: "program_account", account: "Pool" });
    raw.accounts.spare = { kind: "shared", space: 104, owner: { pubkey: "11111111111111111111111111111111" } };
    raw.genesis.exports.push({ role: "spare", from: "@scratch" });
  });
  assert.match(
    problem,
    /genesis\.exports\[\d+\]\.from: `@scratch` is owned by the program under test, but \[accounts\]\.spare names another owner; drop that owner or export another account/
  );
});

test("the native lending-pool recipe allocates its state accounts and builds tick 0 from them", () => {
  const adapterPath = path.join(FIXTURES, "recipes", "lending-pool", "adapter.toml");
  const idl = GenericIdlSchema.parse(JSON.parse(readFileSync(path.join(FIXTURES, "..", "programs", "lending_pool", "idl", "lending_pool.json"), "utf8")));
  const compiled = compileRecipe(validateAdapter(parseToml(readFileSync(adapterPath, "utf8"), adapterPath), adapterPath), idl);
  assert.deepEqual(compiled.problems, []);
  const rs = compiled.genesisRs!;
  // Raw structs with no discriminator: 50, 113 and 49 bytes.
  for (const [local, label, size] of [
    ["fixture_oracle", "oracle", 50],
    ["fixture_pool", "pool", 113],
    ["fixture_position_ben", "position[ben]", 49]
  ] as const) {
    assert.ok(
      rs.includes(`let ${local} = sim.world.program_account(named_pubkey(&seed, "fixture:program_account:${label}"), program_id, ${size}usize)?;`),
      `${local} is allocated with ${size} bytes`
    );
  }
  assert.ok(rs.indexOf("fixture_position_dan =") < rs.indexOf("// step `price`"), "accounts exist before the first step");
});
