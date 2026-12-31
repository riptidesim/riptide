// The Anchor source tells which instruction creates which account (`init`,
// `init_if_needed`); the IDL does not, so setup gaps read it from source.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { accountsCreatedByInstruction, readAnchorFacts, readAnchorProgramFacts } from "../src/sim/anchor-source.js";
import { planGenesis } from "../src/sim/genesis.js";
import { GenericIdlSchema } from "../src/sim/idl.js";
import { validateAdapter } from "../src/schemas/adapter.js";

const REPO_ROOT = path.resolve(process.cwd(), "..");
const IDL_INSTRUCTIONS = ["initialize", "contribute"];

const LIB_RS = `
#[program]
pub mod fundraiser {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, amount: u64, duration: u16) -> Result<()> {
        ctx.accounts.initialize(amount, duration, &ctx.bumps)
    }

    pub fn contribute<'info>(ctx: Context<'_, '_, 'info, 'info, Contribute<'info>>, amount: u64) -> Result<()> {
        ctx.accounts.contribute(amount)
    }
}
`;

const INSTRUCTIONS_RS = `
#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,
    pub mint_to_raise: Account<'info, Mint>,
    #[account(
        init,
        payer = maker,
        seeds = [b"fundraiser", maker.key().as_ref()],
        bump,
        space = ANCHOR_DISCRIMINATOR + Fundraiser::INIT_SPACE,
    )]
    pub fundraiser: Account<'info, Fundraiser>,
    #[account(
        init,
        payer = maker,
        associated_token::mint = mint_to_raise,
        associated_token::authority = fundraiser,
    )]
    pub vault: Account<'info, TokenAccount>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Contribute<'info> {
    #[account(mut)]
    pub contributor: Signer<'info>,
    pub mint_to_raise: Box<InterfaceAccount<'info, Mint>>,
    // #[account(init)] in a comment is not a constraint
    #[account(mut, has_one = mint_to_raise)]
    pub fundraiser: Account<'info, Fundraiser>,
    #[account(
        init_if_needed,
        payer = contributor,
        seeds = [b"contributor", fundraiser.key().as_ref(), contributor.key().as_ref()],
        bump,
        space = ANCHOR_DISCRIMINATOR + Contributor::INIT_SPACE,
    )]
    pub contributor_account: Account<'info, Contributor>,
    #[account(mut, associated_token::mint = mint_to_raise, associated_token::authority = contributor)]
    pub contributor_ata: Account<'info, TokenAccount>,
}
`;

const rust = (...texts: string[]) => texts.map((text, index) => ({ file: `src/${index}.rs`, text }));

test("init and init_if_needed accounts are read per instruction from Anchor source", () => {
  const created = accountsCreatedByInstruction(readAnchorFacts(rust(LIB_RS, INSTRUCTIONS_RS), IDL_INSTRUCTIONS));
  assert.deepEqual([...(created.get("initialize") ?? [])].sort(), ["fundraiser", "vault"]);
  assert.deepEqual([...(created.get("contribute") ?? [])], ["contributor_account"]);
});

test("only the IDL's instructions are instructions: a helper sharing their Context is not", () => {
  // The escrow shape: each instruction delegates to helpers that take its Context.
  const lib = `
#[program]
pub mod escrow {
    use super::*;
    pub fn make_offer(context: Context<MakeOffer>, id: u64) -> Result<()> {
        instructions::make_offer::save_offer(context, id)
    }
    pub fn take_offer(context: Context<TakeOffer>) -> Result<()> {
        instructions::take_offer::withdraw_and_close_vault(context)
    }
}`;
  const helpers = `
#[derive(Accounts)]
pub struct MakeOffer<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,
    #[account(init, payer = maker, space = 8)]
    pub offer: Account<'info, Offer>,
}
#[derive(Accounts)]
pub struct TakeOffer<'info> {
    #[account(mut)]
    pub taker: Signer<'info>,
    #[account(init_if_needed, payer = taker, associated_token::mint = mint, associated_token::authority = taker)]
    pub taker_token_account_a: Account<'info, TokenAccount>,
}
pub fn save_offer(context: Context<MakeOffer>, id: u64) -> Result<()> { Ok(()) }
pub fn withdraw_and_close_vault(ctx: Context<TakeOffer>) -> Result<()> { Ok(()) }
pub fn handler(ctx: Context<TakeOffer>) -> Result<()> { Ok(()) }`;

  const created = accountsCreatedByInstruction(readAnchorFacts(rust(lib, helpers), ["makeOffer", "take_offer"]));

  assert.deepEqual([...created.keys()].sort(), ["make_offer", "take_offer"]);
  assert.deepEqual([...(created.get("take_offer") ?? [])], ["taker_token_account_a"]);
});

test("source that is not Anchor yields nothing, so setup gaps stay as they are", () => {
  assert.equal(readAnchorFacts(rust("fn main() {}"), IDL_INSTRUCTIONS).instructions.size, 0);
});

async function fundraiserRepo(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "riptide-anchor-source-"));
  await writeFile(path.join(root, "Anchor.toml"), "[programs.localnet]\nfundraiser = \"Eoiuq1dXvHxh6dLx3wh9gj8kSAUpga11krTrbfF5XYsC\"\n");
  await mkdir(path.join(root, "programs", "fundraiser", "src", "instructions"), { recursive: true });
  await writeFile(path.join(root, "programs", "fundraiser", "src", "lib.rs"), LIB_RS);
  await writeFile(path.join(root, "programs", "fundraiser", "src", "instructions", "mod.rs"), INSTRUCTIONS_RS);
  await mkdir(path.join(root, "target", "idl"), { recursive: true });
  await writeFile(
    path.join(root, "target", "idl", "fundraiser.json"),
    await readFile(path.join(REPO_ROOT, "fixtures", "idls", "fundraiser.json"))
  );
  return root;
}

test("in a workspace with two programs, facts come only from the program the IDL describes", async () => {
  const root = await fundraiserRepo();
  // A second program whose `Initialize` creates nothing: read by mistake, it
  // would hide that the fundraiser's `initialize` creates the vault.
  await mkdir(path.join(root, "programs", "other", "src"), { recursive: true });
  await writeFile(
    path.join(root, "programs", "other", "src", "lib.rs"),
    [
      "use anchor_lang::prelude::*;",
      "#[program]",
      "pub mod other {",
      "    pub fn initialize(_ctx: Context<Initialize>) -> Result<()> { Ok(()) }",
      "}",
      "#[derive(Accounts)]",
      "pub struct Initialize<'info> {",
      "    pub maker: Signer<'info>,",
      "}",
      ""
    ].join("\n")
  );
  await writeFile(path.join(root, "programs", "fundraiser", "Cargo.toml"), '[package]\nname = "fundraiser"\n');
  await writeFile(path.join(root, "programs", "other", "Cargo.toml"), '[package]\nname = "other"\n');

  const facts = await readAnchorProgramFacts(path.join(root, "target", "idl", "fundraiser.json"));
  const created = accountsCreatedByInstruction(facts);
  assert.ok(created.get("initialize")?.has("vault"), JSON.stringify([...(created.get("initialize") ?? [])]));
});

test("the program is the crate whose package or lib is named for the IDL, not one with an example of that name", async () => {
  const root = await fundraiserRepo();
  // Neither directory is named `fundraiser`. The real program names its lib in
  // single-quoted TOML; the other only has an example called `fundraiser`.
  await rename(path.join(root, "programs", "fundraiser"), path.join(root, "programs", "core"));
  await writeFile(
    path.join(root, "programs", "core", "Cargo.toml"),
    "[package]\nname = 'core-program'\n\n[lib]\nname = 'fundraiser'\ncrate-type = ['cdylib', 'lib']\n"
  );
  await mkdir(path.join(root, "programs", "tools", "src"), { recursive: true });
  await writeFile(
    path.join(root, "programs", "tools", "src", "lib.rs"),
    "use anchor_lang::prelude::*;\n#[derive(Accounts)]\npub struct Initialize<'info> {\n    pub maker: Signer<'info>,\n}\n"
  );
  await writeFile(
    path.join(root, "programs", "tools", "Cargo.toml"),
    '[package]\nname = "tools"\n\n[[example]]\nname = "fundraiser"\npath = "examples/fundraiser.rs"\n'
  );

  const facts = await readAnchorProgramFacts(path.join(root, "target", "idl", "fundraiser.json"));
  assert.ok(accountsCreatedByInstruction(facts).get("initialize")?.has("vault"));
});

test("the Anchor workspace is found from the IDL path", async () => {
  const root = await fundraiserRepo();
  const facts = await readAnchorProgramFacts(path.join(root, "target", "idl", "fundraiser.json"));
  assert.deepEqual([...(accountsCreatedByInstruction(facts).get("contribute") ?? [])], ["contributor_account"]);
});

test("an account a mapped instruction creates is no setup gap; one an unmapped instruction creates names it", async () => {
  const root = await fundraiserRepo();
  const idl = GenericIdlSchema.parse(JSON.parse(await readFile(path.join(root, "target", "idl", "fundraiser.json"), "utf8")));
  const adapter = validateAdapter(
    {
      protocol: "generic",
      program_so: "target/deploy/fundraiser.so",
      idl_path: path.join(root, "target", "idl", "fundraiser.json"),
      accounts: { fundraiser: { kind: "shared", space: 99 } },
      instructions: { contribute: { action: "contribute", amount: "amount" } },
      state_mapping: { "fundraiser.current_amount": "raised" },
      actions: { contribute: { takes: ["amount"] } },
      observations: { raised: "uint" },
      personas: { backer: { action_rate_multiplier: 1, action_weights: { contribute: 1 }, triggers: [] } }
    },
    path.join(root, ".riptide", "adapters", "fundraiser.toml")
  );
  const facts = await readAnchorProgramFacts(path.join(root, "target", "idl", "fundraiser.json"));
  const gaps = planGenesis(adapter, idl, facts).gaps;
  assert.ok(!gaps.some((gap) => gap.account === "contributor_account"), JSON.stringify(gaps.map((gap) => gap.account)));
  const fundraiser = gaps.find((gap) => gap.account === "fundraiser");
  assert.match(fundraiser!.reason, /`initialize` creates it/);
  const vault = gaps.find((gap) => gap.account === "vault");
  assert.match(vault!.reason, /`initialize` creates it/);
});

test("token accounts and mints the program never creates get the runtime helper that creates them", async () => {
  const facts = readAnchorFacts(rust(LIB_RS, INSTRUCTIONS_RS), IDL_INSTRUCTIONS);
  const contribute = facts.instructions.get("contribute")!;
  assert.deepEqual(contribute.find((field) => field.name === "mint_to_raise")?.token, { kind: "mint" });
  assert.deepEqual(contribute.find((field) => field.name === "contributor_ata")?.token, {
    kind: "token_account",
    mint: "mint_to_raise",
    authority: "contributor",
    associated: true
  });

  const root = await fundraiserRepo();
  const idl = GenericIdlSchema.parse(JSON.parse(await readFile(path.join(root, "target", "idl", "fundraiser.json"), "utf8")));
  const adapter = validateAdapter(
    {
      protocol: "generic",
      program_so: "target/deploy/fundraiser.so",
      idl_path: path.join(root, "target", "idl", "fundraiser.json"),
      accounts: { fundraiser: { kind: "shared", space: 99 } },
      instructions: { contribute: { action: "contribute", amount: "amount" } },
      state_mapping: { "fundraiser.current_amount": "raised" },
      actions: { contribute: { takes: ["amount"] } },
      observations: { raised: "uint" },
      personas: { backer: { action_rate_multiplier: 1, action_weights: { contribute: 1 }, triggers: [] } }
    },
    path.join(root, ".riptide", "adapters", "fundraiser.toml")
  );
  const gaps = planGenesis(adapter, idl, await readAnchorProgramFacts(path.join(root, "target", "idl", "fundraiser.json"))).gaps;
  assert.match(gaps.find((gap) => gap.account === "mint_to_raise")!.reason, /sim\.world\.spl_mint\(/);
  const ata = gaps.find((gap) => gap.account === "contributor_ata")!.reason;
  assert.match(ata, /`contributor`'s associated token account for `mint_to_raise`; the program never creates it/);
  assert.match(ata, /sim\.world\.spl_associated_token_account\(/);
});

test("a token account's setup note describes the mapped instruction's account, not a namesake's", async () => {
  // Both call the slot `owner_tokens`, for different mints; only `stake` is mapped.
  const source = `
    pub fn deposit(ctx: Context<Deposit>) -> Result<()> { Ok(()) }
    pub fn stake(ctx: Context<Stake>) -> Result<()> { Ok(()) }
    ${["Deposit", "Stake"]
      .map(
        (name) => `#[derive(Accounts)]
    pub struct ${name}<'info> {
        pub owner: Signer<'info>,
        #[account(mut, token::mint = ${name === "Stake" ? "gem_mint" : "usdc_mint"}, token::authority = owner)]
        pub owner_tokens: Account<'info, TokenAccount>,
    }`
      )
      .join("\n")}`;
  const instruction = (name: string) => ({
    name,
    discriminator: [name.length],
    accounts: [{ name: "owner", signer: true }, { name: "owner_tokens", writable: true }],
    args: []
  });
  const root = await mkdtemp(path.join(os.tmpdir(), "riptide-setup-note-"));
  const rawIdl = { instructions: [instruction("deposit"), instruction("stake")], accounts: [], types: [] };
  await writeFile(path.join(root, "bank.json"), JSON.stringify(rawIdl));
  const idl = GenericIdlSchema.parse(rawIdl);
  const note = (mapped: string) => {
    const adapter = validateAdapter(
      {
        protocol: "generic",
        program_so: "bank.so",
        idl_path: path.join(root, "bank.json"),
        accounts: { owner_tokens: { kind: "agent", space: 165, decoder: "spl_token_account" } },
        instructions: { [mapped]: { action: mapped } },
        state_mapping: { "owner_tokens.amount": "balance" },
        actions: { [mapped]: { takes: [] } },
        observations: { balance: "uint" },
        personas: { user: { action_rate_multiplier: 1, action_weights: { [mapped]: 1 }, triggers: [] } }
      },
      path.join(root, "bank.toml")
    );
    return planGenesis(adapter, idl, readAnchorFacts(rust(source), ["deposit", "stake"])).gaps.find((gap) => gap.account === "owner_tokens")!.reason;
  };
  assert.match(note("deposit"), /SPL token account for `usdc_mint`/);
  assert.match(note("stake"), /SPL token account for `gem_mint`/);
});

test("a token account a mapped instruction creates empty still needs a funded one: the gap stays", async () => {
  // As in an AMM swap: the trader's input token account is `init_if_needed`,
  // so the program creates it empty, and a swap from it needs a balance.
  const source = INSTRUCTIONS_RS.replace(
    "#[account(mut, associated_token::mint = mint_to_raise, associated_token::authority = contributor)]",
    "#[account(init_if_needed, payer = contributor, associated_token::mint = mint_to_raise, associated_token::authority = contributor)]"
  );
  const facts = readAnchorFacts(rust(LIB_RS, source), IDL_INSTRUCTIONS);
  assert.deepEqual([...accountsCreatedByInstruction(facts).get("contribute")!].sort(), ["contributor_account", "contributor_ata"]);

  const root = await fundraiserRepo();
  const idl = GenericIdlSchema.parse(JSON.parse(await readFile(path.join(root, "target", "idl", "fundraiser.json"), "utf8")));
  const adapter = validateAdapter(
    {
      protocol: "generic",
      program_so: "target/deploy/fundraiser.so",
      idl_path: path.join(root, "target", "idl", "fundraiser.json"),
      accounts: { fundraiser: { kind: "shared", space: 99 } },
      instructions: { contribute: { action: "contribute", amount: "amount" } },
      state_mapping: { "fundraiser.current_amount": "raised" },
      actions: { contribute: { takes: ["amount"] } },
      observations: { raised: "uint" },
      personas: { backer: { action_rate_multiplier: 1, action_weights: { contribute: 1 }, triggers: [] } }
    },
    path.join(root, ".riptide", "adapters", "fundraiser.toml")
  );
  const gaps = planGenesis(adapter, idl, facts).gaps;
  assert.ok(!gaps.some((gap) => gap.account === "contributor_account"));
  const ata = gaps.find((gap) => gap.account === "contributor_ata")!.reason;
  assert.match(ata, /`contribute` creates it empty when missing/);
  assert.match(ata, /sim\.world\.spl_associated_token_account\(/);
});
