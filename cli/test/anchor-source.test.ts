// The Anchor source tells which instruction creates which account (`init`,
// `init_if_needed`); the IDL does not, so setup gaps read it from source.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { accountsCreatedByInstruction, readAnchorCreatedAccounts } from "../src/sim/anchor-source.js";
import { planGenesis } from "../src/sim/genesis.js";
import { GenericIdlSchema } from "../src/sim/idl.js";
import { validateAdapter } from "../src/schemas/adapter.js";

const REPO_ROOT = path.resolve(process.cwd(), "..");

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

test("init and init_if_needed accounts are read per instruction from Anchor source", () => {
  const created = accountsCreatedByInstruction([LIB_RS, INSTRUCTIONS_RS]);
  assert.deepEqual([...(created.get("initialize") ?? [])].sort(), ["fundraiser", "vault"]);
  assert.deepEqual([...(created.get("contribute") ?? [])], ["contributor_account"]);
});

test("source that is not Anchor yields nothing, so setup gaps stay as they are", () => {
  assert.equal(accountsCreatedByInstruction(["fn main() {}"]).size, 0);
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

test("the Anchor workspace is found from the IDL path", async () => {
  const root = await fundraiserRepo();
  const created = await readAnchorCreatedAccounts(path.join(root, "target", "idl", "fundraiser.json"));
  assert.deepEqual([...(created.get("contribute") ?? [])], ["contributor_account"]);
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
  const created = await readAnchorCreatedAccounts(path.join(root, "target", "idl", "fundraiser.json"));
  const gaps = planGenesis(adapter, idl, created).gaps;
  assert.ok(!gaps.some((gap) => gap.account === "contributor_account"), JSON.stringify(gaps.map((gap) => gap.account)));
  const fundraiser = gaps.find((gap) => gap.account === "fundraiser");
  assert.match(fundraiser!.reason, /`initialize` creates it/);
  const vault = gaps.find((gap) => gap.account === "vault");
  assert.match(vault!.reason, /`initialize` creates it/);
});
