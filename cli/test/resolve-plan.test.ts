// IDL account resolution: which instruction accounts the generated `resolve`
// derives from declared seeds, relations and addresses, and which the caller
// must pass. The IDL below has the shape of an Anchor 1.x constant-product
// AMM (PDA pool, PDA authority, ATA vaults, `has_one` relations).

import test from "node:test";
import assert from "node:assert/strict";

import { GenericIdlSchema } from "../src/sim/idl.js";
import { planInstructionResolution } from "../src/sim/resolve-plan.js";
import { renderTypes } from "../src/sim/render-types.js";
import { renderExecutor, renderFlows } from "../src/sim/render-flows.js";
import { planGenesis } from "../src/sim/genesis.js";
import { validateAdapter } from "../src/schemas/adapter.js";

const TOKEN = [6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133, 237, 95, 91, 55, 145, 58, 140, 245, 133, 126, 255, 0, 169];
const ATA_PROGRAM = [140, 151, 37, 143, 78, 36, 137, 241, 187, 61, 16, 41, 20, 142, 13, 131, 11, 90, 19, 153, 218, 255, 16, 132, 4, 142, 123, 216, 219, 233, 248, 89];
const AUTHORITY = [...Buffer.from("authority")];

function ata(name: string, owner: string, mint: string, writable = true) {
  return {
    name,
    writable,
    pda: {
      seeds: [
        { kind: "account", path: owner },
        { kind: "const", value: TOKEN },
        { kind: "account", path: mint }
      ],
      program: { kind: "const", value: ATA_PROGRAM }
    }
  };
}

const poolSelfSeeds = {
  seeds: [
    { kind: "account", path: "pool.amm", account: "Pool" },
    { kind: "account", path: "pool.mint_a", account: "Pool" },
    { kind: "account", path: "pool.mint_b", account: "Pool" }
  ]
};
const authoritySeeds = {
  seeds: [
    { kind: "account", path: "pool.amm", account: "Pool" },
    { kind: "account", path: "mint_a" },
    { kind: "account", path: "mint_b" },
    { kind: "const", value: AUTHORITY }
  ]
};

const IDL = GenericIdlSchema.parse({
  address: "UPxp2moQFWsGqfFd3ynqG2W9mj9CTjH68NN2bYUAqV1",
  instructions: [
    {
      name: "create_amm",
      discriminator: [242, 91, 21, 170, 5, 68, 125, 64],
      accounts: [
        { name: "amm", writable: true, pda: { seeds: [{ kind: "arg", path: "id" }] } },
        { name: "admin" },
        { name: "payer", writable: true, signer: true },
        { name: "system_program", address: "11111111111111111111111111111111" }
      ],
      args: [
        { name: "id", type: "pubkey" },
        { name: "fee", type: "u16" }
      ]
    },
    {
      name: "create_pool",
      discriminator: [233, 146, 209, 142, 207, 104, 64, 188],
      accounts: [
        { name: "amm", pda: { seeds: [{ kind: "account", path: "amm.id", account: "Amm" }] } },
        {
          name: "pool",
          writable: true,
          pda: {
            seeds: [
              { kind: "account", path: "amm" },
              { kind: "account", path: "mint_a" },
              { kind: "account", path: "mint_b" }
            ]
          }
        },
        {
          name: "pool_authority",
          pda: {
            seeds: [
              { kind: "account", path: "amm" },
              { kind: "account", path: "mint_a" },
              { kind: "account", path: "mint_b" },
              { kind: "const", value: AUTHORITY }
            ]
          }
        },
        { name: "mint_a" },
        { name: "mint_b" },
        ata("pool_account_a", "pool_authority", "mint_a"),
        { name: "payer", writable: true, signer: true },
        { name: "token_program", address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }
      ],
      args: []
    },
    {
      name: "swap",
      discriminator: [248, 198, 158, 145, 225, 117, 135, 200],
      accounts: [
        { name: "amm", pda: { seeds: [{ kind: "account", path: "amm.id", account: "Amm" }] }, relations: ["pool"] },
        { name: "pool", pda: poolSelfSeeds },
        { name: "pool_authority", pda: authoritySeeds },
        { name: "trader", signer: true },
        { name: "mint_a", relations: ["pool"] },
        { name: "mint_b", relations: ["pool"] },
        ata("pool_account_a", "pool_authority", "mint_a"),
        ata("trader_account_a", "trader", "mint_a"),
        { name: "payer", writable: true, signer: true },
        { name: "token_program", address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }
      ],
      args: [
        { name: "swap_a", type: "bool" },
        { name: "input_amount", type: "u64" }
      ]
    },
    {
      name: "grouped",
      discriminator: [1, 1, 1, 1, 1, 1, 1, 1],
      accounts: [{ name: "group", accounts: [{ name: "inner" }] }],
      args: []
    }
  ],
  accounts: [
    { name: "Amm", discriminator: [143, 245, 200, 17, 74, 214, 196, 135] },
    { name: "Pool", discriminator: [241, 154, 109, 4, 17, 177, 109, 188] }
  ],
  types: [
    {
      name: "Amm",
      type: {
        kind: "struct",
        fields: [
          { name: "id", type: "pubkey" },
          { name: "admin", type: "pubkey" },
          { name: "fee", type: "u16" }
        ]
      }
    },
    {
      name: "Pool",
      type: {
        kind: "struct",
        fields: [
          { name: "amm", type: "pubkey" },
          { name: "mint_a", type: "pubkey" },
          { name: "mint_b", type: "pubkey" }
        ]
      }
    }
  ]
});

function instruction(name: string) {
  const found = IDL.instructions.find((ix) => ix.name === name);
  assert.ok(found, name);
  return found;
}

test("resolve plan: an arg-seeded PDA is derived; the unconstrained account and the signer are free", () => {
  const plan = planInstructionResolution(instruction("create_amm"), IDL)!;
  assert.deepEqual(plan.free, ["admin", "payer"]);
  assert.deepEqual(plan.steps.find((step) => step.account === "amm"), {
    account: "amm",
    how: "pda",
    seeds: [{ kind: "arg", arg: "id", type: "pubkey" }],
    program: { kind: "self" }
  });
});

test("resolve plan: a PDA seeded by its own fields is free; everything downstream of it derives", () => {
  const plan = planInstructionResolution(instruction("create_pool"), IDL)!;
  assert.deepEqual(plan.free, ["amm", "mint_a", "mint_b", "payer"]);
  assert.deepEqual(
    plan.steps.map((step) => [step.account, step.how]),
    [
      ["token_program", "address"],
      ["pool", "pda"],
      ["pool_authority", "pda"],
      ["pool_account_a", "pda"]
    ]
  );
  const vault = plan.steps.find((step) => step.account === "pool_account_a");
  assert.deepEqual(vault, {
    account: "pool_account_a",
    how: "pda",
    seeds: [
      { kind: "account", account: "pool_authority" },
      { kind: "const", bytes: TOKEN },
      { kind: "account", account: "mint_a" }
    ],
    program: { kind: "const", bytes: ATA_PROGRAM }
  });
});

test("resolve plan: relations read the related account's fields at their Borsh offsets", () => {
  const plan = planInstructionResolution(instruction("swap"), IDL)!;
  assert.deepEqual(plan.free, ["pool", "trader", "payer"]);
  assert.deepEqual(plan.steps.find((step) => step.account === "mint_b"), {
    account: "mint_b",
    how: "relation",
    from: "pool",
    offset: 8 + 32 + 32
  });
  assert.deepEqual(plan.steps.find((step) => step.account === "pool_authority"), {
    account: "pool_authority",
    how: "pda",
    seeds: [
      { kind: "field", account: "pool", offset: 8, length: 32 },
      { kind: "account", account: "mint_a" },
      { kind: "account", account: "mint_b" },
      { kind: "const", bytes: AUTHORITY }
    ],
    program: { kind: "self" }
  });
});

test("resolve plan: a nested account group's member is one of the instruction's accounts", () => {
  assert.deepEqual(planInstructionResolution(instruction("grouped"), IDL), { free: ["inner"], steps: [] });
});

test("generated types: each resolvable instruction gets a Free struct and a resolve method", () => {
  const rust = renderTypes(IDL);
  assert.match(rust, /pub struct SwapFree \{\n    pub pool: Pubkey,\n    pub trader: Pubkey,\n    pub payer: Pubkey,\n\}/);
  assert.match(rust, /pub fn resolve\(self, world: &World, free: SwapFree\) -> Result<Self>/);
  assert.match(rust, /let mint_b = read_pubkey\(world, &pool, 72, "swap", "pool", "mint_b"\)\?;/);
  assert.match(rust, /Pubkey::find_program_address\(&\[&self\.data\.id\.to_bytes\(\)\], &program_id\)/);
  assert.match(rust, /pub struct GroupedFree \{\n    pub inner: Pubkey,\n\}/);
});

test("generated resolve reports a gone account as AccountGone, which a persona step skips", () => {
  const rust = renderTypes(IDL);
  assert.match(
    rust,
    /\.ok_or_else\(\|\| riptide_sim::AccountGone \{\n\s+instruction: instruction\.to_string\(\),\n\s+account: \*account,\n\s+source: source\.to_string\(\),\n\s+slot: slot\.to_string\(\),\n\s+\}\)\?/
  );
});

test("generated builders expose the accounts they hold by name", () => {
  const rust = renderTypes(IDL);
  assert.match(
    rust,
    /impl SwapBuilder \{[\s\S]*?pub fn resolved_accounts\(&self\) -> Result<&SwapInstructionAccounts> \{\n        self\.accounts\n            \.as_ref\(\)\n            \.ok_or_else\(\|\| anyhow!\("swap: no accounts set; call resolve or accounts first"\)\)/
  );
  const noResolvers = renderTypes(GenericIdlSchema.parse({ ...IDL, instructions: [instruction("grouped")] }));
  assert.match(noResolvers, /use riptide_sim::anyhow::\{anyhow, Result\};/);
  assert.match(noResolvers, /pub fn resolved_accounts\(&self\) -> Result<&GroupedInstructionAccounts>/);
});

test("the generated executor resolves an instruction's derivable accounts from the IDL", () => {
  const adapter = validateAdapter(
    {
      protocol: "generic",
      program_so: "out/amm.so",
      idl_path: "out/amm.json",
      accounts: { pool: { kind: "shared", space: 128 } },
      instructions: { swap: { action: "swap", amount: "input_amount" } },
      state_mapping: { "pool.reserve": "reserve" },
      actions: { swap: { takes: [] } },
      observations: { reserve: "uint" },
      personas: { trader: { action_rate_multiplier: 1, action_weights: { swap: 1 }, triggers: [] } }
    },
    "amm.toml"
  );
  const executor = renderExecutor(adapter, IDL);
  const exec = executor.slice(executor.indexOf("fn build_swap("), executor.indexOf("fn build_swap(") + 2000);

  assert.match(exec, /\.resolve\(world, crate::types::SwapFree \{/);
  assert.match(exec, /pool: self\.pool,/);
  assert.match(exec, /trader: \*actor,/);
  // Derived by `resolve` from IDL seeds and relations: never declared, never a TODO.
  assert.doesNotMatch(exec, /pool_authority:/);
  assert.doesNotMatch(exec, /trader_account_a:/);
  assert.doesNotMatch(exec, /TODO\(account\): `(amm|pool_authority|mint_a|pool_account_a|trader_account_a)`/);
  assert.doesNotMatch(exec, /SwapInstructionAccounts/);
  // No per-agent lookup is left, so the `anyhow!` macro import would be unused.
  assert.match(executor, /use riptide_sim::anyhow::\{bail, Result\};/);
});

function swapAdapter() {
  return validateAdapter(
    {
      protocol: "generic",
      program_so: "out/amm.so",
      idl_path: "out/amm.json",
      accounts: { pool: { kind: "shared", space: 128 } },
      instructions: { swap: { action: "swap", amount: "input_amount" } },
      state_mapping: { "pool.reserve": "reserve" },
      actions: { swap: { takes: [] } },
      observations: { reserve: "uint" },
      personas: { trader: { action_rate_multiplier: 1, action_weights: { swap: 1 }, triggers: [] } }
    },
    "amm.toml"
  );
}

function withSwapAccount(account: Record<string, unknown>) {
  const raw = JSON.parse(JSON.stringify(IDL)) as { instructions: Array<{ name: string; accounts: unknown[] }> };
  raw.instructions.find((ix) => ix.name === "swap")!.accounts.push(account);
  return GenericIdlSchema.parse(raw);
}

test("a second signer seat the IDL ties to nothing is the actor: the generated sim signs it", () => {
  const executor = renderExecutor(swapAdapter(), IDL);
  const exec = executor.slice(executor.indexOf("fn build_swap("), executor.indexOf("fn build_swap(") + 2000);
  assert.match(exec, /payer: \*actor,/);
  assert.doesNotMatch(exec, /TODO\(account\): `payer`/);
  assert.ok(!planGenesis(swapAdapter(), IDL).gaps.some((gap) => gap.kind === "additional_signer"));
});

test("a signer seat the IDL ties to stored state stays a gap: it must be that key", () => {
  const idl = withSwapAccount({ name: "authority", signer: true, relations: ["pool"] });
  const gap = planGenesis(swapAdapter(), idl).gaps.find((entry) => entry.account === "authority");
  assert.equal(gap?.kind, "additional_signer");
  assert.match(gap!.reason, /has_one|relation/);
});

test("an undeclared account resolve derives is a tick-0 setup gap whose marker is in flows.rs", () => {
  const plan = planGenesis(swapAdapter(), IDL);
  const flows = renderFlows(swapAdapter(), IDL, plan);
  const authority = plan.gaps.find((gap) => gap.account === "pool_authority");
  assert.equal(authority?.kind, "program_constrained_address");
  assert.match(authority!.reason, /derives it|resolve/);
  assert.ok(!plan.gaps.some((gap) => gap.kind === "unresolved_account"), JSON.stringify(plan.gaps.map((g) => [g.account, g.kind])));
  for (const gap of plan.gaps) {
    if (gap.file === "src/flows.rs") assert.ok(flows.includes(gap.marker), `${gap.account}: ${gap.marker}`);
  }
});

test("instruction_name tries longer discriminators first, so a prefix cannot claim another's data", () => {
  const idl = GenericIdlSchema.parse({
    address: "UPxp2moQFWsGqfFd3ynqG2W9mj9CTjH68NN2bYUAqV1",
    instructions: [
      { name: "short", discriminator: [7], accounts: [], args: [] },
      { name: "long", discriminator: [7, 1], accounts: [], args: [] }
    ],
    accounts: [],
    types: []
  });
  const rust = renderTypes(idl);
  assert.match(rust, /\(&\[7, 1\], "long"\),\n\s+\(&\[7\], "short"\),/);
});

test("instruction args render as typed literals and named persona lookups, which clippy accepts", () => {
  const raw = JSON.parse(JSON.stringify(IDL)) as { instructions: Array<{ name: string; args: unknown[] }> };
  raw.instructions.find((ix) => ix.name === "swap")!.args.push({ name: "min_output_amount", type: "u64" });
  const adapter = validateAdapter(
    {
      protocol: "generic",
      program_so: "out/amm.so",
      idl_path: "out/amm.json",
      accounts: { pool: { kind: "shared", space: 128 } },
      instructions: {
        swap: {
          action: "swap",
          amount: "input_amount",
          args: { swap_a: "@persona.swap_a", min_output_amount: 0 }
        }
      },
      state_mapping: { "pool.reserve": "reserve" },
      actions: { swap: { takes: [] } },
      observations: { reserve: "uint" },
      personas: {
        trader: { action_rate_multiplier: 1, action_weights: { swap: 1 }, persona_args: { swap_a: true }, triggers: [] }
      }
    },
    "amm.toml"
  );
  const executor = renderExecutor(adapter, GenericIdlSchema.parse(raw));

  assert.match(executor, /\n {16}swap_a: self\.persona_bool\(actor, "swap_a"\),\n/);
  assert.match(executor, /\n {16}min_output_amount: 0_u64,\n/);
  assert.doesNotMatch(executor, /\d+ as u64\)/, "a cast literal trips clippy::unnecessary_cast");
  assert.match(executor, /fn persona_bool\(&self, actor: &Pubkey, key: &str\) -> bool \{/);
});
