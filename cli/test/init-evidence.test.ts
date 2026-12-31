// How `riptide init` decides what each account of an instruction is: from the
// IDL and the program's source, with where it is declared or that it is a guess, and left out rather
// than mapped wrong.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import TOML from "toml";

import { runInit } from "../src/commands/init.js";
import { buildHealthReport } from "../src/health/index.js";
import { loadAdapter } from "../src/adapter/resolve.js";
import { readAnchorProgramFacts } from "../src/sim/anchor-source.js";
import { planGenesis } from "../src/sim/genesis.js";
import { GenericIdlSchema } from "../src/sim/idl.js";

interface Mapping {
  instruction: string;
  amount: string | null;
  args: Record<string, number>;
  source_read: boolean;
  accounts: Array<{ slot: string; how: string; entry?: string; guess: boolean; basis: string; at?: string }>;
}
interface AdapterJson {
  mapped_instructions: string[];
  mappings: Mapping[];
  unmapped_instructions: Array<{ instruction: string; accounts_resolved: boolean; reason: string; next: string }>;
  readiness: { status: string; findings: string[] };
}
interface AdapterToml {
  accounts: Record<string, { kind: string; space: number; idl_type?: string; decoder?: string; address?: string }>;
  instructions: Record<string, { action: string; amount?: string; args?: Record<string, number>; account_entries?: Record<string, string> }>;
  lineage: { inferred_assumptions: string[]; unsupported_fields: string[] };
}

const seed = (text: string) => ({ kind: "const", value: [...Buffer.from(text)] });
const key = (account: string) => ({ kind: "account", path: account });
const field = (from: string, account: string) => ({ kind: "account", path: from, account });
const u64 = (name: string) => ({ name, type: "u64" });
const DISCRIMINATOR = [1, 2, 3, 4, 5, 6, 7, 8];

const USDC_CONST = `pub const USDC_MINT: Pubkey = pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");`;
const GEM_CONST = `pub const GEM_MINT: Pubkey = Pubkey::from_str_const("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");`;

async function init(idl: Record<string, unknown>, source?: string, otherFiles: Record<string, string> = {}, folder = "bank") {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "riptide-init-evidence-"));
  await mkdir(path.join(cwd, "target", "deploy"), { recursive: true });
  await mkdir(path.join(cwd, "target", "idl"), { recursive: true });
  await writeFile(path.join(cwd, "Anchor.toml"), '[programs.localnet]\nbank = "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS"\n');
  await writeFile(path.join(cwd, "target", "deploy", "bank.so"), "so");
  await writeFile(
    path.join(cwd, "target", "idl", "bank.json"),
    JSON.stringify({ address: "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS", metadata: { name: "bank" }, ...idl })
  );
  if (source !== undefined) {
    await mkdir(path.join(cwd, "programs", folder, "src"), { recursive: true });
    for (const [file, text] of Object.entries({ ...otherFiles, "lib.rs": source })) await writeFile(path.join(cwd, "programs", folder, "src", file), text);
  }
  let stdout = "";
  const exit = await runInit({ force: false, dir: cwd, json: true }, { stdoutWrite: (chunk) => void (stdout += chunk), stderrWrite: () => undefined });
  assert.equal(exit, 0, stdout);
  const adapterPath = path.join(cwd, ".riptide", "adapters", "bank.toml");
  const body = await readFile(adapterPath, "utf8");
  const { data } = JSON.parse(stdout) as { data: { adapters: AdapterJson[]; warnings: string[] } };
  const [json] = data.adapters;
  return { cwd, adapterPath, body, warnings: data.warnings, json: json!, toml: JSON.parse(JSON.stringify(TOML.parse(body))) as AdapterToml };
}

function slotOf(json: AdapterJson, instruction: string, slot: string) {
  return json.mappings.find((entry) => entry.instruction === instruction)?.accounts.find((entry) => entry.slot === slot);
}

function unmapped(json: AdapterJson, instruction: string) {
  const entry = json.unmapped_instructions.find((candidate) => candidate.instruction === instruction);
  assert.ok(entry, `${instruction} is mapped`);
  return entry;
}

// A share vault: anyone deposits, an admin sets it up and runs it, a keeper
// touches other people's positions.
const TOKENS = [{ name: "vault_tokens", writable: true }, { name: "user_tokens", writable: true }, { name: "deposit_mint" }];
const BANK_IDL = {
  instructions: [
    {
      name: "initialize",
      discriminator: [0],
      accounts: [
        { name: "payer", signer: true, writable: true },
        { name: "vault_state", writable: true, pda: { seeds: [seed("vault"), key("deposit_mint")] } },
        { name: "deposit_mint" },
        { name: "system_program", address: "11111111111111111111111111111111" }
      ],
      args: []
    },
    {
      name: "deposit",
      discriminator: [1],
      accounts: [{ name: "vault_state", writable: true }, { name: "user", signer: true }, ...TOKENS, { name: "token_program" }],
      args: [u64("amount")]
    },
    {
      name: "redeem",
      discriminator: [2],
      accounts: [{ name: "vault_state", writable: true }, { name: "user", signer: true }, ...TOKENS, { name: "token_program" }],
      args: [u64("shares"), u64("min_assets_out")]
    },
    {
      name: "claim_epoch",
      discriminator: [3],
      accounts: [{ name: "vault_state", writable: true }, { name: "user", signer: true }],
      args: [u64("epoch")]
    },
    {
      name: "set_fee",
      discriminator: [4],
      accounts: [{ name: "vault_state", writable: true }, { name: "boss", signer: true }],
      args: [u64("amount")]
    },
    {
      name: "close_position",
      discriminator: [5],
      accounts: [{ name: "position", writable: true }, { name: "holder", signer: true }],
      args: []
    },
    {
      name: "liquidate",
      discriminator: [6],
      accounts: [{ name: "position", writable: true }, { name: "keeper", signer: true }],
      args: []
    },
    {
      name: "rebalance",
      discriminator: [7],
      accounts: [{ name: "vault_state", writable: true }, { name: "user", signer: true }],
      args: []
    },
    { name: "preview", discriminator: [8], accounts: [{ name: "vault_state" }], args: [], returns: "u64" },
    {
      name: "swap",
      discriminator: [9],
      accounts: [{ name: "vault_state", writable: true }, { name: "user", signer: true }, ...TOKENS, { name: "token_program" }],
      args: [u64("amount_in"), { name: "side", type: "u8" }, u64("min_amount_out")]
    }
  ],
  accounts: [
    { name: "VaultState", discriminator: DISCRIMINATOR },
    { name: "Position", discriminator: DISCRIMINATOR }
  ],
  types: [
    { name: "Mode", type: { kind: "enum", variants: [{ name: "Open" }, { name: "Capped", fields: ["u64"] }] } },
    {
      name: "VaultState",
      type: { kind: "struct", fields: [{ name: "boss", type: "pubkey" }, u64("total"), { name: "mode", type: { defined: { name: "Mode" } } }] }
    },
    { name: "Position", type: { kind: "struct", fields: [{ name: "owner", type: "pubkey" }, u64("shares")] } }
  ]
};

const BANK_RS = `
#[program]
pub mod bank {
    use super::*;
    pub fn initialize(ctx: Context<Initialize>) -> Result<()> { Ok(()) }
    pub fn deposit(ctx: Context<MoveFunds>, amount: u64) -> Result<()> { Ok(()) }
    pub fn redeem(ctx: Context<MoveFunds>, shares: u64, min_assets_out: u64) -> Result<()> { Ok(()) }
    pub fn claim_epoch(ctx: Context<Claim>, epoch: u64) -> Result<()> { Ok(()) }
    pub fn set_fee(ctx: Context<SetFee>, amount: u64) -> Result<()> { Ok(()) }
    pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> { Ok(()) }
    pub fn liquidate(ctx: Context<Liquidate>) -> Result<()> { Ok(()) }
    pub fn rebalance<'info>(ctx: Context<'_, '_, 'info, 'info, Rebalance<'info>>) -> Result<()> {
        for account in ctx.remaining_accounts { touch(account)?; }
        Ok(())
    }
    pub fn preview(ctx: Context<Preview>) -> Result<u64> { Ok(0) }
    pub fn swap(ctx: Context<MoveFunds>, amount_in: u64, side: u8, min_amount_out: u64) -> Result<()> { Ok(()) }
}
#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + 49, seeds = [b"vault", deposit_mint.key().as_ref()], bump)]
    pub vault_state: Account<'info, VaultState>,
    pub deposit_mint: InterfaceAccount<'info, Mint>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct MoveFunds<'info> {
    #[account(mut)]
    pub vault_state: Box<Account<'info, VaultState>>,
    pub user: Signer<'info>,
    #[account(mut, token::mint = deposit_mint, token::authority = vault_state)]
    pub vault_tokens: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = deposit_mint, constraint = user_tokens.owner == user.key() @ BankError::NotYours)]
    pub user_tokens: InterfaceAccount<'info, TokenAccount>,
    pub deposit_mint: InterfaceAccount<'info, Mint>,
    pub token_program: Interface<'info, TokenInterface>,
}
#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub vault_state: Account<'info, VaultState>,
    pub user: Signer<'info>,
}
#[derive(Accounts)]
pub struct SetFee<'info> {
    #[account(mut, has_one = boss)]
    pub vault_state: Account<'info, VaultState>,
    pub boss: Signer<'info>,
}
#[derive(Accounts)]
pub struct ClosePosition<'info> {
    #[account(mut, constraint = position.owner == holder.key())]
    pub position: Account<'info, Position>,
    pub holder: Signer<'info>,
}
#[derive(Accounts)]
pub struct Liquidate<'info> {
    #[account(mut)]
    pub position: Account<'info, Position>,
    pub keeper: Signer<'info>,
}
#[derive(Accounts)]
pub struct Rebalance<'info> {
    #[account(mut)]
    pub vault_state: Account<'info, VaultState>,
    pub user: Signer<'info>,
}
#[derive(Accounts)]
pub struct Preview<'info> {
    pub vault_state: Account<'info, VaultState>,
}
`;

test("a vault's deposit maps from its source types and constraints, not its slot names", async () => {
  const { json, toml } = await init(BANK_IDL, BANK_RS);
  assert.equal(toml.instructions.deposit?.amount, "amount");
  // 8 + pubkey + u64 + an enum's tag and widest variant.
  assert.deepEqual(toml.accounts.vault_state, { kind: "shared", space: 57 });
  assert.deepEqual(toml.accounts.vault_tokens, { kind: "shared", space: 165, decoder: "spl_token_account" });
  assert.deepEqual(toml.accounts.user_tokens, { kind: "agent", space: 165, decoder: "spl_token_account" });
  assert.deepEqual(toml.accounts.deposit_mint, { kind: "shared", space: 82, decoder: "spl_mint" });
  // Its authority is declared, but any vault may be passed.
  assert.equal(slotOf(json, "deposit", "vault_tokens")?.guess, true);
  assert.match(slotOf(json, "deposit", "vault_tokens")!.basis, /`vault_state` its authority.*no constraint fixes which account/);
  assert.match(slotOf(json, "deposit", "user_tokens")!.basis, /`user`/);
  assert.notEqual(json.readiness.status, "rejected", json.readiness.findings.join("\n"));
});

test("a guess is marked wherever the mapping is shown", async () => {
  const { json, toml, body } = await init(BANK_IDL, BANK_RS);
  const program = slotOf(json, "deposit", "token_program")!;
  assert.equal(program?.guess, true);
  assert.match(program.basis, /Token-2022/);
  assert.match(toml.lineage.inferred_assumptions.join("\n"), /`deposit` rests on guesses to check: .*`token_program`.*`amount` is the amount/);
  assert.doesNotMatch(body, /proven|guessed/i);
  assert.match(body, /# a guess to check: from programs\/bank\/src\/lib\.rs:\d+[^\n]*no constraint fixes which account `[^\n]*\n\[accounts\.vault_tokens\]/);
});

test("an instruction only a stored key may sign is not a persona action", async () => {
  const { json } = await init(BANK_IDL, BANK_RS);
  const entry = unmapped(json, "set_fee");
  assert.match(entry.reason, /`boss` must be the key `vault_state\.boss` stores/);
  assert.match(entry.next, /setup/);
});

test("an account that is one user's is mapped for its owner and withheld for anyone else", async () => {
  const { json, toml } = await init(BANK_IDL, BANK_RS);
  assert.equal(toml.accounts.position?.kind, "agent");
  assert.ok(json.mapped_instructions.includes("close_position"));
  // Mapping it would have each keeper liquidate its own position.
  assert.match(unmapped(json, "liquidate").reason, /`position` is a `Position` that stores its `owner`, and nothing ties it to a signer/);
});

test("setup calls, views and handlers with unlisted accounts are named as such", async () => {
  const { json } = await init(BANK_IDL, BANK_RS);
  assert.match(unmapped(json, "initialize").reason, /creates `vault_state`, at an address every sender shares: a second call fails/);
  assert.match(unmapped(json, "preview").reason, /writes no account/);
  const rebalance = unmapped(json, "rebalance");
  assert.match(rebalance.reason, /remaining_accounts/);
  assert.equal(rebalance.accounts_resolved, true);
});

test("a number that is not an amount is never bound as one", async () => {
  const { json } = await init(BANK_IDL, BANK_RS);
  const entry = unmapped(json, "claim_epoch");
  assert.equal(entry.accounts_resolved, true);
  assert.match(entry.reason, /`epoch`, which is not named like an amount/);
});

test("a slippage floor is sent as 0, marked as a guess and said when init runs", async () => {
  const { json, toml, warnings } = await init(BANK_IDL, BANK_RS);
  assert.deepEqual(warnings, ["bank, `redeem`: `min_assets_out` is sent as 0: check whether this is your slippage limit"]);
  // One init leaves unmapped says it where the line to add is offered.
  assert.match(unmapped(json, "swap").next, /`min_amount_out` is sent as 0: check whether this is your slippage limit/);
  assert.deepEqual(toml.instructions.redeem, { action: "redeem", amount: "shares", args: { min_assets_out: 0 } });
  const redeem = json.mappings.find((entry) => entry.instruction === "redeem")!;
  assert.deepEqual(redeem.args, { min_assets_out: 0 });
  assert.match(toml.lineage.inferred_assumptions.join("\n"), /`redeem` rests on guesses to check: .*`min_assets_out` is a slippage floor \(its name\), sent as 0/);
  assert.notEqual(json.readiness.status, "rejected", json.readiness.findings.join("\n"));
});

test("a floor the program refuses at zero is left to the developer; one it only skips at zero is not", async () => {
  const withBody = (body: string) =>
    BANK_RS.replace("min_assets_out: u64) -> Result<()> { Ok(()) }", `min_assets_out: u64) -> Result<()> { ${body} Ok(()) }`);
  for (const refusal of [
    "require!(min_assets_out > 0, BankError::NoFloor);",
    "require_gt!(min_assets_out, 0, BankError::NoFloor);",
    "if min_assets_out == 0 { return err!(BankError::NoFloor); }",
    // A floor under the floor: 0 is refused wherever the stored minimum is above it.
    "require!(min_assets_out >= ctx.accounts.vault_state.minimum, BankError::NoFloor);",
    "require!(ctx.accounts.vault_state.minimum <= min_assets_out, BankError::NoFloor);",
    "require_gte!(min_assets_out, ctx.accounts.vault_state.minimum);",
    "if min_assets_out < ctx.accounts.vault_state.minimum { return err!(BankError::NoFloor); }",
    "if ctx.accounts.vault_state.minimum > min_assets_out { return Err(BankError::NoFloor.into()); }",
    "if paused || min_assets_out < ctx.accounts.vault_state.minimum { return err!(BankError::NoFloor); }",
    'if min_assets_out < ctx.accounts.vault_state.minimum { msg!("too low"); return err!(BankError::NoFloor); }'
  ]) {
    const { json } = await init(BANK_IDL, withBody(refusal));
    assert.match(unmapped(json, "redeem").next, /min_assets_out = <u64>/, refusal);
  }
  const stored = await init(BANK_IDL, withBody("require_eq!(min_assets_out, ctx.accounts.vault_state.minimum);"));
  assert.match(unmapped(stored.json, "redeem").next, /hand-authored flow.*`min_assets_out` must equal `vault_state\.minimum`/);
  for (const allowed of [
    "if min_assets_out > 0 { check_floor()?; }",
    "require!(assets >= min_assets_out, BankError::Slippage);",
    "require_gte!(assets, min_assets_out);",
    "if paused || min_assets_out > assets { return err!(BankError::NoFloor); }",
    "if assets < min_assets_out { return err!(BankError::Slippage); }"
  ]) {
    const { json } = await init(BANK_IDL, withBody(allowed));
    assert.ok(json.mapped_instructions.includes("redeem"), allowed);
  }
});

test("a minimum that is a rate or a deposit size is never sent as 0", async () => {
  const [initialize, deposit, redeem, ...rest] = BANK_IDL.instructions;
  for (const name of ["min_rate_out", "min_deposit", "min_out_bps"]) {
    const { json } = await init({ ...BANK_IDL, instructions: [initialize, deposit, { ...redeem, args: [u64("shares"), u64(name)] }, ...rest] }, BANK_RS);
    assert.match(unmapped(json, "redeem").next, new RegExp(`${name} = <u64>`));
  }
});

test("the line offered for an instruction that needs values maps it once they are filled in", async () => {
  const { cwd, adapterPath, body, json } = await init(BANK_IDL, BANK_RS);
  const line = /`(swap = \{.*\})`/.exec(unmapped(json, "swap").next)?.[1];
  assert.equal(line, 'swap = { action = "swap", amount = "amount_in", args = { side = <u8>, min_amount_out = 0 } }');
  await writeFile(
    adapterPath,
    body
      .replace("[instructions]\n", `[instructions]\n${line!.replace("<u8>", "1")}\n`)
      .replace("[actions.deposit]", '[actions.swap]\nlabel = "Swap"\n\n[actions.deposit]')
      .replace("action_weights = { ", "action_weights = { swap = 1, ")
  );
  const report = await buildHealthReport({ cwd, probeTool: async () => ({ found: true, version: "0" }) as never });
  assert.deepEqual(report.adapters.map((adapter) => [adapter.load, adapter.lint === "fail" ? adapter.findings : "ok"]), [["pass", "ok"]]);
});

test("the entries offered for an instruction with open accounts map it once somebody says whose they are", async () => {
  // `pay_out` moves a stored position into a token account the source says nothing about.
  const payOut = {
    name: "pay_out",
    discriminator: [10],
    accounts: [
      { name: "vault_state", writable: true },
      { name: "keeper", signer: true },
      { name: "position", writable: true },
      { name: "destination", writable: true }
    ],
    args: [u64("epoch"), u64("min_assets_out")]
  };
  const source = `
#[program]
pub mod bank {
    pub fn pay_out(ctx: Context<PayOut>, epoch: u64, min_assets_out: u64) -> Result<()> { Ok(()) }
}
#[derive(Accounts)]
pub struct PayOut<'info> {
    #[account(mut)]
    pub vault_state: Account<'info, VaultState>,
    pub keeper: Signer<'info>,
    #[account(mut)]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub destination: InterfaceAccount<'info, TokenAccount>,
}`;
  // Another instruction maps, so `vault_state` is not declared on its own.
  const ping = { name: "ping", discriminator: [11], accounts: [{ name: "user", signer: true }, { name: "deposit_mint" }], args: [] };
  const { cwd, adapterPath, body, json } = await init({ ...BANK_IDL, instructions: [payOut, ping] }, source);
  const { next } = unmapped(json, "pay_out");
  const entries = [...next.matchAll(/`(\[accounts\.\w+\])` with ((?:`[^`]+`(?:, )?)+)/g)].map(
    ([, header, lines]) => `${header}\n${[...lines!.matchAll(/`([^`]+)`/g)].map((line) => line[1]).join("\n")}`
  );
  assert.deepEqual(entries, [
    '[accounts.position]\nkind = "<agent or shared>"\nspace = 48',
    '[accounts.destination]\nkind = "<agent or shared>"\nspace = 165\ndecoder = "spl_token_account"',
    '[accounts.vault_state]\nkind = "shared"\nspace = 57'
  ]);
  const line = /`(pay_out = \{.*\})`/.exec(next)![1]!;
  assert.equal(line, 'pay_out = { action = "pay_out", args = { epoch = <u64>, min_assets_out = 0 } }');

  await writeFile(
    adapterPath,
    body
      .replace("[instructions]\n", `${entries.join("\n\n").replaceAll("<agent or shared>", "shared")}\n\n[instructions]\n${line.replace("<u64>", "1")}\n`)
      .replace("[actions.ping]", '[actions.pay_out]\nlabel = "Pay out"\n\n[actions.ping]')
      .replace("action_weights = { ", "action_weights = { pay_out = 1, ")
  );
  const report = await buildHealthReport({ cwd, probeTool: async () => ({ found: true, version: "0" }) as never });
  assert.deepEqual(report.adapters.map((adapter) => [adapter.load, adapter.lint === "fail" ? adapter.findings : "ok"]), [["pass", "ok"]]);
});

test("an arg that must be a stored value is left to a flow that reads it", async () => {
  for (const check of [
    "require!(ctx.accounts.vault_state.total == epoch, BankError::Stale);",
    "let vault_state = &ctx.accounts.vault_state; require_eq!(epoch, vault_state.total, BankError::Stale);"
  ]) {
    const { json } = await init(BANK_IDL, BANK_RS.replace("epoch: u64) -> Result<()> { Ok(()) }", `epoch: u64) -> Result<()> { ${check} Ok(()) }`));
    const { next } = unmapped(json, "claim_epoch");
    assert.match(next, /flow that reads the account first: `epoch` must equal `vault_state\.total`/, check);
    assert.doesNotMatch(next, /<u64>/);
  }
});

test("no line is offered for an arg that is a list, whatever else is open", async () => {
  const [, deposit, , claimEpoch] = BANK_IDL.instructions;
  const list = [{ name: "epochs", type: { vec: "u64" } }];
  for (const accounts of [claimEpoch!.accounts, [...claimEpoch!.accounts, { name: "extra", writable: true, optional: true }], [...claimEpoch!.accounts, { name: "destination", writable: true }]]) {
    const { json } = await init({ ...BANK_IDL, instructions: [deposit, { ...claimEpoch, accounts, args: list }] });
    assert.equal(unmapped(json, "claim_epoch").next, "send it from a hand-authored flow: an adapter cannot write the list `epochs`");
  }
});

test("a slot already declared for another instruction is not offered a second entry", async () => {
  const { json } = await init(BANK_IDL, BANK_RS);
  // `position` is the holder's own for `close_position`; whose `liquidate` takes is open.
  const { next } = unmapped(json, "liquidate");
  assert.match(next, /`position` is declared as `agent`/);
  assert.doesNotMatch(next, /\[accounts\.position\]/);
});

test("the lines offered for an instruction whose slot means something else elsewhere give it an entry of its own", async () => {
  const [, deposit] = BANK_IDL.instructions;
  // `move_out` calls the actor's own tokens `vault_tokens`, and says nothing about `destination`.
  const moveOut = {
    name: "move_out",
    discriminator: [10],
    accounts: [{ name: "user", signer: true }, { name: "vault_tokens", writable: true }, { name: "destination", writable: true }],
    args: [u64("amount")]
  };
  const source = `${BANK_RS.replace("pub fn preview", "pub fn move_out(ctx: Context<MoveOut>, amount: u64) -> Result<()> { Ok(()) }\n    pub fn preview")}
#[derive(Accounts)]
pub struct MoveOut<'info> {
    pub user: Signer<'info>,
    #[account(mut, constraint = vault_tokens.owner == user.key(), constraint = vault_tokens.mint == GEM_MINT)]
    pub vault_tokens: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub destination: InterfaceAccount<'info, TokenAccount>,
}
${GEM_CONST}`;
  const { json } = await init({ ...BANK_IDL, instructions: [deposit, moveOut] }, source);
  const { next } = unmapped(json, "move_out");
  const [, entry] = /account_entries = \{ vault_tokens = "(\w+)" \}/.exec(next)!;
  assert.notEqual(entry, "vault_tokens");
  assert.match(next, new RegExp(`\\[accounts\\.${entry}\\]\` with \`kind = "agent"`));
});

test("an adapter with nothing mapped shows the action and persona its first instruction needs", async () => {
  const only = BANK_IDL.instructions.filter(({ name }) => name === "claim_epoch");
  const { cwd, adapterPath, body, json } = await init({ ...BANK_IDL, instructions: only }, BANK_RS);
  assert.deepEqual(json.mapped_instructions, []);
  const line = /`(claim_epoch = \{.*\})`/.exec(unmapped(json, "claim_epoch").next)![1]!.replace("<u64>", "1");
  const template = body.slice(body.indexOf("#   [actions.")).split("\n\n")[0]!.replace(/^#( {3})?/gm, "").replaceAll("<action>", "claim_epoch");
  await writeFile(adapterPath, body.replace("[instructions]\n", `[instructions]\n${line}\n`).replace("\n[lineage]\n", `\n${template}\n\n[lineage]\n`));
  const report = await buildHealthReport({ cwd, probeTool: async () => ({ found: true, version: "0" }) as never });
  assert.deepEqual(report.adapters.map((adapter) => [adapter.load, adapter.lint === "fail" ? adapter.findings : "ok"]), [["pass", "ok"]]);
});

test("state its admin signs for is the program's, not one per persona", async () => {
  const { toml } = await init({
    instructions: [{ name: "pause", discriminator: [1], accounts: [{ name: "vault_state", writable: true, relations: [] }, { name: "admin", signer: true, relations: ["vault_state"] }], args: [] }],
    accounts: [{ name: "VaultState", discriminator: DISCRIMINATOR }],
    types: [{ name: "VaultState", type: { kind: "struct", fields: [{ name: "admin", type: "pubkey" }, u64("total")] } }]
  });
  assert.equal(toml.accounts.vault_state?.kind, "shared");
});

test("no `[accounts]` entry is offered for a second signer the generated sim cannot sign as", async () => {
  const { json } = await init({
    instructions: [
      {
        name: "settle",
        discriminator: [1],
        accounts: [{ name: "payer", signer: true }, { name: "position", writable: true }, { name: "owner", signer: true, relations: ["position"] }],
        args: []
      }
    ],
    accounts: BANK_IDL.accounts,
    types: BANK_IDL.types
  });
  const { next } = unmapped(json, "settle");
  assert.match(next, /hand-authored flow that also signs as `owner`/);
  assert.doesNotMatch(next, /\[accounts/);
});

test("without source, a PDA seed's annotation still says an account's type", async () => {
  const { json, toml } = await init({
    instructions: [
      {
        name: "swap",
        discriminator: [1],
        accounts: [
          { name: "trader", signer: true },
          { name: "amm", writable: true, pda: { seeds: [seed("amm"), field("amm.config", "PoolState")] } }
        ],
        args: [u64("amount_in")]
      }
    ],
    accounts: [{ name: "PoolState", discriminator: DISCRIMINATOR }],
    types: [{ name: "PoolState", type: { kind: "struct", fields: [{ name: "config", type: "pubkey" }, u64("reserve")] } }]
  });
  assert.deepEqual(toml.accounts.amm, { kind: "shared", space: 48, idl_type: "PoolState" });
  assert.match(slotOf(json, "swap", "amm")!.basis, /a PDA seed in the IDL reads `amm\.config` of a `PoolState`/);
  assert.notEqual(json.readiness.status, "rejected", json.readiness.findings.join("\n"));
});

test("one slot name holding two types is two accounts, and the less used one gets a name of its own", async () => {
  const flash = (name: string, type: string) => ({
    name,
    discriminator: [name.length],
    accounts: [
      { name: "caller", signer: true },
      { name: "session", writable: true, pda: { seeds: [field("session.nonce", type)] } }
    ],
    args: []
  });
  const session = (name: string) => ({ name, type: { kind: "struct", fields: [u64("nonce")] } });
  const { json, toml } = await init({
    instructions: [flash("settle_loan", "LoanSession"), flash("extend_loan", "LoanSession"), flash("settle_auction", "AuctionSession")],
    accounts: [{ name: "LoanSession", discriminator: DISCRIMINATOR }, { name: "AuctionSession", discriminator: DISCRIMINATOR }],
    types: [session("LoanSession"), session("AuctionSession")]
  });
  assert.equal(toml.accounts.session?.idl_type, "LoanSession");
  assert.deepEqual([...json.mapped_instructions].sort(), ["extend_loan", "settle_auction", "settle_loan"]);
  assert.equal(toml.accounts.session_in_settle_auction?.idl_type, "AuctionSession");
  assert.deepEqual(toml.instructions.settle_auction?.account_entries, { session: "session_in_settle_auction" });
  assert.equal(slotOf(json, "settle_auction", "session")?.entry, "session_in_settle_auction");
  assert.equal(slotOf(json, "settle_loan", "session")?.entry, "session");
});

test("an account the call itself creates is not laid down for it at tick 0", async () => {
  const { json, toml } = await init(
    {
      instructions: [
        {
          name: "open_round",
          discriminator: [1],
          // Anchor leaves `pda` out when it cannot express a seed.
          accounts: [{ name: "payer", signer: true, writable: true }, { name: "round", writable: true }],
          args: []
        }
      ],
      accounts: [{ name: "Round", discriminator: DISCRIMINATOR }],
      types: [{ name: "Round", type: { kind: "struct", fields: [u64("total")] } }]
    },
    `
#[program]
pub mod bank { pub fn open_round(ctx: Context<OpenRound>) -> Result<()> { Ok(()) } }
#[derive(Accounts)]
pub struct OpenRound<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 16, seeds = [b"round", &next_round().to_le_bytes()], bump)]
    pub round: Account<'info, Round>,
}`
  );
  assert.match(unmapped(json, "open_round").reason, /creates `round`, at an address the IDL does not give/);
  assert.equal(toml.instructions?.open_round, undefined);
});

test("a shared account is a guess unless every seed can be read", async () => {
  const { json } = await init({
    instructions: [
      {
        name: "poke",
        discriminator: [1],
        accounts: [
          { name: "caller", signer: true },
          { name: "ledger", writable: true, pda: { seeds: [seed("ledger"), { kind: "arg", path: "whose" }, field("ledger.total", "Ledger")] } }
        ],
        args: []
      }
    ],
    accounts: [{ name: "Ledger", discriminator: DISCRIMINATOR }],
    types: [{ name: "Ledger", type: { kind: "struct", fields: [u64("total")] } }]
  });
  assert.equal(slotOf(json, "poke", "ledger")?.guess, true);
});

test("an instruction too large to explain in one lineage entry does not get the adapter rejected", async () => {
  const names = Array.from({ length: 60 }, (_, index) => `a_long_descriptive_name_for_entry_${index}`);
  const { json, toml } = await init({
    instructions: [
      { name: "ping", discriminator: [1], accounts: [{ name: "caller", signer: true }, { name: "tally", writable: true }], args: [] },
      { name: "tune", discriminator: [2], accounts: [{ name: "caller", signer: true }, { name: "settings", writable: true }], args: names.map(u64) },
      { name: "sweep", discriminator: [3], accounts: names.map((name) => ({ name, writable: true })), args: [] }
    ],
    accounts: [{ name: "Tally", discriminator: DISCRIMINATOR }, { name: "Settings", discriminator: DISCRIMINATOR }],
    types: [
      { name: "Tally", type: { kind: "struct", fields: [u64("count")] } },
      { name: "Settings", type: { kind: "struct", fields: names.map(u64) } }
    ]
  });
  assert.deepEqual(json.mapped_instructions, ["ping"]);
  assert.notEqual(json.readiness.status, "rejected", json.readiness.findings.join("\n").slice(0, 300));
  assert.ok(toml.lineage.unsupported_fields.every((line) => Buffer.byteLength(line) <= 1024));
  // The whole reason stays in the JSON.
  assert.match(unmapped(json, "sweep").reason, /entry_59/);
});

test("holding a token account does not prove who may sign", async () => {
  const { json } = await init(BANK_IDL, BANK_RS);
  const user = slotOf(json, "deposit", "user")!;
  assert.equal(user?.guess, true);
  assert.match(user.basis, /a check inside the handler would not show/);
});

const DELEGATE_IDL = {
  instructions: [
    {
      name: "open_ledger",
      discriminator: [1],
      accounts: [{ name: "owner", signer: true }, { name: "ledger", writable: true, pda: { seeds: [seed("ledger"), key("owner")] } }],
      args: []
    },
    {
      name: "spend",
      discriminator: [2],
      accounts: [{ name: "authority", signer: true }, { name: "ledger", writable: true, pda: { seeds: [seed("ledger"), field("ledger.owner", "Ledger")] } }],
      args: [u64("amount")]
    },
    {
      name: "collect",
      discriminator: [3],
      accounts: [{ name: "caller", signer: true }, { name: "ledger", writable: true, pda: { seeds: [seed("ledger"), field("ledger.owner", "Ledger")] } }],
      args: []
    }
  ],
  accounts: [{ name: "Ledger", discriminator: DISCRIMINATOR }],
  types: [{ name: "Ledger", type: { kind: "struct", fields: [{ name: "owner", type: "pubkey" }, { name: "session_key", type: "pubkey" }, u64("total")] } }]
};
const DELEGATE_RS = `
#[program]
pub mod bank {
    pub fn open_ledger(ctx: Context<OpenLedger>) -> Result<()> { Ok(()) }
    pub fn spend(ctx: Context<Spend>, amount: u64) -> Result<()> { Ok(()) }
    pub fn collect(ctx: Context<Collect>) -> Result<()> { Ok(()) }
}
#[derive(Accounts)]
pub struct OpenLedger<'info> {
    pub owner: Signer<'info>,
    #[account(init_if_needed, payer = owner, space = 48, seeds = [b"ledger", owner.key().as_ref()], bump)]
    pub ledger: Account<'info, Ledger>,
}
#[derive(Accounts)]
pub struct Spend<'info> {
    /// The owner or a session key.
    pub authority: Signer<'info>,
    #[account(mut, seeds = [b"ledger", ledger.owner.as_ref()], bump)]
    pub ledger: Account<'info, Ledger>,
}
#[derive(Accounts)]
pub struct Collect<'info> {
    pub caller: Signer<'info>,
    #[account(mut, seeds = [b"ledger", ledger.owner.as_ref()], bump)]
    pub ledger: Account<'info, Ledger>,
}
`;

test("an `authority` is guessed to act for an owner whose account stores a session key, and only then", async () => {
  const { json, toml } = await init(DELEGATE_IDL, DELEGATE_RS);
  assert.equal(toml.accounts.ledger?.kind, "agent");
  const ledger = slotOf(json, "spend", "ledger")!;
  assert.equal(ledger?.guess, true);
  assert.match(ledger.basis, /`ledger\.session_key`/);
  assert.match(unmapped(json, "collect").reason, /`ledger` is a `Ledger` that stores its `owner`/);

  // Without one, `authority` may as well be the program's admin.
  const keyless = structuredClone(DELEGATE_IDL);
  keyless.types[0]!.type.fields.splice(1, 1);
  assert.match(unmapped((await init(keyless, DELEGATE_RS)).json, "spend").reason, /`ledger` is a `Ledger` that stores its `owner`/);
});

test("an instruction read from the IDL alone says so", async () => {
  const { json, toml } = await init({ ...DELEGATE_IDL, instructions: DELEGATE_IDL.instructions.slice(0, 1) });
  const [opened] = json.mappings;
  assert.equal(opened!.source_read, false);
  assert.match(toml.lineage.inferred_assumptions.join("\n"), /`open_ledger` rests on guesses to check: only the IDL was read/);
  const withSource = await init(DELEGATE_IDL, DELEGATE_RS);
  assert.equal(withSource.json.mappings[0]!.source_read, true);
});

test("a written account the IDL makes optional is the agent's call, not left out silently", async () => {
  const payout = (name: string, writable: boolean) => ({
    name,
    discriminator: [name.length],
    accounts: [{ name: "caller", signer: true }, { name: "tally", writable: true }, { name: "receipt", optional: true, ...(writable ? { writable } : {}) }],
    args: []
  });
  const { json } = await init({
    instructions: [payout("settle", true), payout("inspect", false)],
    accounts: [{ name: "Tally", discriminator: DISCRIMINATOR }],
    types: [{ name: "Tally", type: { kind: "struct", fields: [u64("count")] } }]
  });
  const settle = unmapped(json, "settle");
  assert.equal(settle.accounts_resolved, true);
  assert.match(settle.reason, /writes `receipt`, which the IDL makes optional/);
  assert.match(settle.next, /settle = \{ action = "settle", account_entries = \{\} \}/);
  assert.deepEqual(json.mapped_instructions, ["inspect"]);
});

test("seeds the IDL leaves out are read from the source, and two names for one address are named", async () => {
  const tokens = (name: string) => ({
    name,
    discriminator: [name.length],
    accounts: [{ name: "user", signer: true }, { name: "vault", writable: true }, { name: name === "put" ? "vault_tokens" : "vault_ata", writable: true }],
    args: [u64("amount")]
  });
  const struct = (name: string, account: string) => `
#[derive(Accounts)]
pub struct ${name}<'info> {
    pub user: Signer<'info>,
    #[account(mut, seeds = [b"vault", &vault.version], bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"tokens", &vault.version],
        bump, token::authority = vault)]
    pub ${account}: Account<'info, TokenAccount>,
}`;
  const { cwd, adapterPath, json, toml } = await init(
    {
      instructions: [
        { name: "found", discriminator: [9], accounts: [{ name: "founder", signer: true }, { name: "vault_tokens", writable: true }], args: [{ name: "version", type: "u8" }] },
        tokens("put"),
        tokens("take")
      ],
      accounts: [{ name: "Vault", discriminator: DISCRIMINATOR }],
      types: [{ name: "Vault", type: { kind: "struct", fields: [{ name: "version", type: { array: ["u8", 1] } }, u64("total")] } }]
    },
    `
#[program]
pub mod bank {
    pub fn found(ctx: Context<Found>, version: u8) -> Result<()> { Ok(()) }
    pub fn put(ctx: Context<Put>, amount: u64) -> Result<()> { Ok(()) }
    pub fn take(ctx: Context<Take>, amount: u64) -> Result<()> { Ok(()) }
}
#[derive(Accounts)]
pub struct Found<'info> {
    pub founder: Signer<'info>,
    #[account(init, payer = founder, seeds = [b"tokens", &[version]], bump, token::authority = vault)]
    pub vault_tokens: Account<'info, TokenAccount>,
}
${struct("Put", "vault_tokens")}
${struct("Take", "vault_ata")}`
  );
  assert.match(slotOf(json, "put", "vault_tokens")!.basis, /a PDA of `b"tokens", &vault\.version`, which the IDL leaves out/);
  assert.match(toml.lineage.inferred_assumptions.join("\n"), /`vault_ata` and `vault_tokens`.*one address/);

  const idlPath = path.join(cwd, "target", "idl", "bank.json");
  const idl = GenericIdlSchema.parse(JSON.parse(await readFile(idlPath, "utf8")));
  const loaded = await loadAdapter(adapterPath);
  assert.ok(loaded.ok);
  const { gaps } = planGenesis(loaded.value.adapter, idl, await readAnchorProgramFacts(idlPath));
  const gap = gaps.find((entry) => entry.account === "vault_ata")!.reason;
  assert.match(gap, /PDA of `b"tokens", &vault\.version`/);
  assert.match(gap, /same account as `vault_tokens`/);
  assert.match(gap, /`found` creates it/);
  assert.doesNotMatch(gap, /never creates it/);
});

test("an authority another instruction ties to a stored key is not any actor here either", async () => {
  const accounts = (config: object) => [{ name: "config_authority", signer: true }, { name: "config", writable: true, ...config }];
  const idl = {
    instructions: [
      { name: "set_rate", discriminator: [1], accounts: accounts({}), args: [] },
      // Its handler compares the key, which neither the IDL nor the struct shows.
      { name: "halt", discriminator: [2], accounts: accounts({}), args: [] }
    ],
    accounts: [{ name: "Config", discriminator: DISCRIMINATOR }],
    types: [{ name: "Config", type: { kind: "struct", fields: [{ name: "authority", type: "pubkey" }, u64("rate")] } }]
  };
  const { json } = await init(
    idl,
    `
#[program]
pub mod bank {
    pub fn set_rate(ctx: Context<SetRate>) -> Result<()> { Ok(()) }
    pub fn halt(ctx: Context<Halt>) -> Result<()> { Ok(()) }
}
#[derive(Accounts)]
pub struct SetRate<'info> {
    #[account(address = config.authority)]
    pub config_authority: Signer<'info>,
    #[account(mut)]
    pub config: Account<'info, Config>,
}
#[derive(Accounts)]
pub struct Halt<'info> {
    pub config_authority: Signer<'info>,
    #[account(mut)]
    pub config: Account<'info, Config>,
}`
  );
  assert.match(unmapped(json, "halt").reason, /signer `config_authority` must be the key `config\.authority` stores in `set_rate`/);
});

test("a signer whose address the source fixes to a constant is not any actor", async () => {
  const { json } = await init(
    {
      instructions: [{ name: "tune", discriminator: [1], accounts: [{ name: "owner", signer: true }, { name: "config", writable: true }], args: [] }],
      accounts: [{ name: "Config", discriminator: DISCRIMINATOR }],
      types: [{ name: "Config", type: { kind: "struct", fields: [u64("rate")] } }]
    },
    `
#[program]
pub mod bank { pub fn tune(ctx: Context<Tune>) -> Result<()> { Ok(()) } }
#[derive(Accounts)]
pub struct Tune<'info> {
    #[account(mut, address = crate::admin::ID @ BankError::NotAdmin)]
    pub owner: Signer<'info>,
    #[account(mut)]
    pub config: Account<'info, Config>,
}`
  );
  assert.match(unmapped(json, "tune").reason, /signer `owner` is limited by a constraint init cannot follow \(`crate::admin::ID`\)/);
});

test("one slot name for token accounts of two mints is two accounts", async () => {
  const move = (name: string, mint: string) => ({
    name,
    discriminator: [name.length],
    accounts: [{ name: "owner", signer: true }, { name: "owner_tokens", writable: true }, { name: mint }],
    args: [u64("amount")]
  });
  const struct = (name: string, mint: string) => `
#[derive(Accounts)]
pub struct ${name}<'info> {
    pub owner: Signer<'info>,
    #[account(mut, token::mint = ${mint}, token::authority = owner)]
    pub owner_tokens: Account<'info, TokenAccount>,
    pub ${mint}: Account<'info, Mint>,
}`;
  const names = [["stake", "gem_mint"], ["unstake", "gem_mint"], ["deposit", "usdc_mint"]] as const;
  const camel = (name: string) => name[0]!.toUpperCase() + name.slice(1);
  const { json, toml } = await init(
    {
      instructions: names.map(([name, mint]) => move(name, mint)),
      accounts: [],
      types: []
    },
    `
#[program]
pub mod bank {
${names.map(([name]) => `    pub fn ${name}(ctx: Context<${camel(name)}>, amount: u64) -> Result<()> { Ok(()) }`).join("\n")}
}
${names.map(([name, mint]) => struct(camel(name), mint)).join("\n")}`
  );
  assert.deepEqual([...json.mapped_instructions].sort(), ["deposit", "stake", "unstake"]);
  assert.deepEqual(toml.instructions.deposit?.account_entries, { owner_tokens: "owner_tokens_usdc_mint" });
  assert.equal(toml.instructions.stake?.account_entries, undefined);
  assert.deepEqual(toml.accounts.owner_tokens_usdc_mint, toml.accounts.owner_tokens);
});

// Accounts that store the actor's profile PDA, not the actor's own key.
const LOAN_IDL = {
  instructions: [
    {
      name: "cancel",
      discriminator: [1],
      accounts: [
        { name: "player_wallet", signer: true },
        { name: "profile", pda: { seeds: [seed("profile"), key("player_wallet")] } },
        { name: "loan", writable: true }
      ],
      args: []
    },
    { name: "expire", discriminator: [2], accounts: [{ name: "caller", signer: true }, { name: "loan", writable: true }], args: [] }
  ],
  accounts: [
    { name: "Loan", discriminator: DISCRIMINATOR },
    { name: "Profile", discriminator: DISCRIMINATOR }
  ],
  types: [
    { name: "Profile", type: { kind: "struct", fields: [u64("wins")] } },
    { name: "Terms", type: { kind: "struct", fields: [{ name: "player", type: { array: ["u8", 32] } }, u64("amount")] } },
    { name: "Loan", type: { kind: "struct", fields: [u64("nonce"), { name: "terms", type: { defined: { name: "Terms" } } }] } }
  ]
};
const loanSource = (visibility: string) => `
#[program]
pub mod bank {
    pub fn cancel(ctx: Context<Cancel>) -> Result<()> { Ok(()) }
    pub fn expire(ctx: Context<Expire>) -> Result<()> { Ok(()) }
}
#[derive(Accounts)]
pub struct Cancel<'info> {
    pub player_wallet: Signer<'info>,
    #[account(seeds = [b"profile", player_wallet.key().as_ref()], bump)]
    pub profile: Account<'info, Profile>,
    #[account(mut, constraint = loan.terms.player == profile.key().to_bytes() @ BankError::NotYours)]
    ${visibility}loan: Account<'info, Loan>,
}
#[derive(Accounts)]
pub struct Expire<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    ${visibility}loan: Account<'info, Loan>,
}`;

test("an account that must store the actor's own PDA is the actor's, not one all share", async () => {
  const { json, toml } = await init(LOAN_IDL, loanSource("pub "));
  assert.equal(toml.accounts.loan?.kind, "agent");
  assert.match(slotOf(json, "cancel", "loan")!.basis, /`loan\.terms\.player` must be `profile`, the actor's own/);
  assert.match(unmapped(json, "expire").reason, /`loan` is a `Loan` that stores its `player`, and nothing ties it to a signer/);
});

test("an account field without `pub` is read like one with it", async () => {
  for (const visibility of ["", "pub(crate) "]) {
    const { json } = await init(LOAN_IDL, loanSource(visibility));
    assert.match(slotOf(json, "cancel", "loan")!.basis, /`Account<Loan>` in the source/, visibility);
  }
});

test("an adapter whose only accounts are a mint and token accounts watches their supply and balance", async () => {
  const { json, adapterPath } = await init(
    {
      instructions: [
        {
          name: "redeem",
          discriminator: [1],
          accounts: [
            { name: "owner", signer: true },
            { name: "share_mint", writable: true },
            { name: "owner_shares", writable: true },
            { name: "token_program", address: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }
          ],
          args: [{ name: "amount", type: "u64" }]
        }
      ]
    },
    `
#[program]
pub mod bank { pub fn redeem(ctx: Context<Redeem>, amount: u64) -> Result<()> { Ok(()) } }
#[derive(Accounts)]
pub struct Redeem<'info> {
    pub owner: Signer<'info>,
    #[account(mut)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut, token::mint = share_mint, token::authority = owner)]
    pub owner_shares: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}`
  );
  assert.deepEqual(json.mapped_instructions, ["redeem"]);
  const loaded = await loadAdapter(adapterPath);
  assert.ok(loaded.ok, JSON.stringify(loaded));
  assert.deepEqual(loaded.value.adapter.observations, {
    "owner_shares.amount": { type: "uint", from: "owner_shares.amount" },
    "share_mint.supply": { type: "uint", from: "share_mint.supply" }
  });
  assert.equal(json.readiness.status, "needs_setup", json.readiness.findings.join("\n"));
});

// Instructions of a bank whose token slots carry one name for several accounts.
const token = (constraint: string) => `#[account(mut${constraint && `, ${constraint}`})]\n    pub owner_tokens: Account<'info, TokenAccount>,`;
async function initMoves(moves: Array<{ name: string; account: string; accounts?: object[]; fields?: string }>, otherFiles: Record<string, string> = { "constants.rs": `${USDC_CONST}\n${GEM_CONST}` }) {
  const camel = (name: string) => name[0]!.toUpperCase() + name.slice(1);
  return init(
    {
      instructions: moves.map(({ name, accounts = [] }, index) => ({
        name,
        discriminator: [index + 1],
        accounts: [{ name: "owner", signer: true }, { name: "owner_tokens", writable: true }, ...accounts],
        args: [u64("amount")]
      })),
      accounts: [{ name: "Pool", discriminator: DISCRIMINATOR }],
      types: [{ name: "Pool", type: { kind: "struct", fields: [{ name: "mint", type: "pubkey" }, u64("total")] } }]
    },
    `
#[program]
pub mod bank {
${moves.map(({ name }) => `    pub fn ${name}(ctx: Context<${camel(name)}>, amount: u64) -> Result<()> { Ok(()) }`).join("\n")}
}
${moves
  .map(
    ({ name, account, fields = "" }) => `#[derive(Accounts)]
pub struct ${camel(name)}<'info> {
    pub owner: Signer<'info>,
    ${token(account)}
    ${fields}
}`
  )
  .join("\n")}`,
    otherFiles
  );
}
const mintField = (name: string) => ({ accounts: [{ name }], fields: `pub ${name}: Account<'info, Mint>,` });
const poolField = (name: string) => ({ accounts: [{ name, writable: true }], fields: `#[account(mut)]\n    pub ${name}: Account<'info, Pool>,` });

test("a token account that fits two entries is left to the developer, with both named", async () => {
  const moves = [
    { name: "stake", account: "token::mint = gem_mint, token::authority = owner", ...mintField("gem_mint") },
    { name: "unstake", account: "token::mint = gem_mint, token::authority = owner", ...mintField("gem_mint") },
    { name: "deposit", account: "token::mint = usdc_mint, token::authority = owner", ...mintField("usdc_mint") },
    // Nothing says of which mint: the program takes the owner's GEM or USDC account.
    { name: "withdraw", account: "token::authority = owner" }
  ];
  // Whichever order the IDL lists them in.
  for (const order of [moves, [...moves].reverse()]) {
    const { json, toml } = await initMoves(order);
    assert.deepEqual([...json.mapped_instructions].sort(), ["deposit", "stake", "unstake"]);
    const { reason, next } = unmapped(json, "withdraw");
    assert.match(reason, /`owner_tokens` is a token account whose mint the source does not name: it could be/);
    for (const [entry, mint] of [["owner_tokens", "gem_mint"], ["owner_tokens_usdc_mint", "usdc_mint"]] as const) {
      assert.ok(entry in toml.accounts, entry);
      assert.match(reason, new RegExp(`\\\`${entry}\\\` \\(mint \\\`${mint}\\\``));
    }
    assert.match(next, /withdraw = \{ action = "withdraw", amount = "amount", account_entries = \{ owner_tokens = "<owner_tokens or owner_tokens_usdc_mint>" \} \}/);
  }
});

test("two pools' mints are two mints, though both are called `mint`", async () => {
  const { json, toml } = await initMoves([
    { name: "deposit", account: "token::mint = pool_a.mint, token::authority = owner", ...poolField("pool_a") },
    { name: "stake", account: "token::mint = pool_b.mint, token::authority = owner", ...poolField("pool_b") }
  ]);
  assert.deepEqual(json.mapped_instructions, ["deposit", "stake"]);
  assert.deepEqual(toml.instructions.stake!.account_entries, { owner_tokens: "owner_tokens_pool_b_mint" });
});

test("an optional account the sim would send anyway is not called left out", async () => {
  const { json, toml } = await initMoves([
    { name: "deposit", account: "token::mint = reward_mint, token::authority = owner", ...mintField("reward_mint") },
    { name: "stake", account: "token::mint = USDC_MINT, token::authority = owner", accounts: [{ name: "reward_mint", optional: true }], fields: "pub reward_mint: Option<Account<'info, Mint>>," }
  ]);
  assert.ok("reward_mint" in toml.accounts);
  assert.deepEqual(json.mapped_instructions, ["deposit"]);
  const { reason, next } = unmapped(json, "stake");
  assert.match(reason, /the generated sim sends `reward_mint`, which the IDL makes optional, because `\[accounts\.reward_mint\]` is declared for `deposit`/);
  assert.match(next, /to leave it out, .*`account_entries`.* `deposit`.*stake = \{ action = "stake", amount = "amount", account_entries = /);
});

test("an optional well-known program is the program the sim sends, not left out", async () => {
  const { json } = await initMoves([
    { name: "deposit", account: "token::mint = USDC_MINT, token::authority = owner", accounts: [{ name: "token_program", optional: true }], fields: "pub token_program: Option<Program<'info, Token>>," }
  ]);
  assert.equal(slotOf(json, "deposit", "token_program")!.how, "program");
});

const OWNED = "token::authority = owner";

test("two mints named by constants are two accounts, however the source names them", async () => {
  for (const mint of [(name: string) => `token::mint = ${name}`, (name: string) => `constraint = owner_tokens.mint == ${name}`, (name: string) => `constraint = constants::${name} == owner_tokens.mint.key()`]) {
    const { json, toml } = await initMoves([
      { name: "deposit", account: `${mint("USDC_MINT")}, ${OWNED}` },
      { name: "stake", account: `${mint("GEM_MINT")}, ${OWNED}` },
      { name: "unstake", account: `${mint("GEM_MINT")}, ${OWNED}` }
    ]);
    assert.deepEqual(json.mapped_instructions, ["deposit", "stake", "unstake"], mint("X"));
    const entries = json.mapped_instructions.map((name) => slotOf(json, name, "owner_tokens")!.entry!);
    assert.notEqual(entries[0], entries[1]);
    assert.equal(entries[1], entries[2]);
    assert.ok(entries.every((entry) => entry in toml.accounts));
  }
});

test("a mint slot fixed to a constant is the account of that constant only", async () => {
  const mintAt = (constant: string) => ({ accounts: [{ name: "mint" }], fields: `#[account(address = ${constant})]\n    pub mint: Account<'info, Mint>,` });
  const { json } = await initMoves([
    { name: "deposit", account: `token::mint = mint, ${OWNED}`, ...mintAt("USDC_MINT") },
    { name: "stake", account: `token::mint = mint, ${OWNED}`, ...mintAt("GEM_MINT") }
  ]);
  for (const slot of ["mint", "owner_tokens"]) assert.notEqual(slotOf(json, "deposit", slot)!.entry, slotOf(json, "stake", slot)!.entry, slot);
});

test("a constant whose address the source does not settle leaves the account unmapped, naming it", async () => {
  const twice = `#[cfg(feature = "devnet")]\n${USDC_CONST}\n#[cfg(not(feature = "devnet"))]\n${GEM_CONST.replace("GEM_MINT", "USDC_MINT")}`;
  for (const constants of ["", twice]) {
    const { json } = await initMoves([{ name: "deposit", account: `token::mint = USDC_MINT, ${OWNED}` }], { "constants.rs": constants });
    assert.deepEqual(json.mapped_instructions, []);
    assert.match(unmapped(json, "deposit").reason, /`owner_tokens` must be `USDC_MINT`, whose address the program's source does not settle \(programs\/bank\/src\/lib\.rs:\d+\)/);
  }
});

test("`a || b` is neither a nor b: the account is left to the developer with both named", async () => {
  const pools = { accounts: [{ name: "pool_a" }, { name: "pool_b" }], fields: "pub pool_a: Account<'info, Pool>,\n    pub pool_b: Account<'info, Pool>," };
  const either = "constraint = owner_tokens.mint == pool_a.mint || owner_tokens.mint == pool_b.mint";
  for (const only of ["pool_a", "pool_b"]) {
    const { json } = await initMoves([
      { name: "deposit", account: `${either}, ${OWNED}`, ...pools },
      { name: "stake", account: `token::mint = ${only}.mint, ${OWNED}`, ...pools }
    ]);
    assert.deepEqual(json.mapped_instructions, ["stake"], only);
    assert.match(unmapped(json, "deposit").reason, /`owner_tokens` may be `pool_a\.mint` or `pool_b\.mint` \(programs\/bank\/src\/lib\.rs:\d+\)/);
  }
});

test("`a && b` requires both", async () => {
  const { json } = await initMoves([{ name: "deposit", account: "constraint = (owner_tokens.mint == USDC_MINT) && owner_tokens.owner == owner.key()" }]);
  assert.equal(slotOf(json, "deposit", "owner_tokens")?.guess, false);
});

test("an instruction that names no mint does not join the only one named elsewhere", async () => {
  const { json } = await initMoves([
    { name: "deposit", account: OWNED },
    { name: "stake", account: `token::mint = GEM_MINT, ${OWNED}` }
  ]);
  assert.deepEqual(json.mapped_instructions, ["stake"]);
  const { reason, next } = unmapped(json, "deposit");
  assert.match(reason, /whose mint the source does not name: it could be `owner_tokens` \(mint `GEM_MINT`, in `stake`\), or another/);
  assert.match(next, /owner_tokens = "<owner_tokens or another entry>"/);
});

test("an accounts struct defined twice maps nothing, whichever file is read last", async () => {
  const old = `#[derive(Accounts)]
pub struct Deposit<'info> {
    pub owner: Signer<'info>,
    ${token(`token::mint = GEM_MINT, ${OWNED}`)}
}`;
  for (const file of ["a_old.rs", "z_old.rs"]) {
    const { json } = await initMoves(
      [
        { name: "deposit", account: `token::mint = USDC_MINT, ${OWNED}` },
        { name: "stake", account: `token::mint = USDC_MINT, ${OWNED}` }
      ],
      { "constants.rs": `${USDC_CONST}\n${GEM_CONST}`, [file]: old }
    );
    assert.deepEqual(json.mapped_instructions, ["stake"], file);
    const { reason } = unmapped(json, "deposit");
    assert.match(reason, /`Deposit` is defined at/);
    assert.ok(reason.includes(`programs/bank/src/${file}:2`) && /src\/lib\.rs:\d+/.test(reason), reason);
  }
});

test("a signer under `||` is not the actor", async () => {
  for (const rule of ["owner.key() == pool.mint || owner.key() == USDC_MINT", "owner.key() == USDC_MINT || owner.key() == pool.mint"]) {
    const { json } = await initMoves([
      { name: "close", account: `token::mint = USDC_MINT, ${OWNED}`, accounts: [{ name: "pool" }], fields: `#[account(constraint = ${rule})]\n    pub pool: Account<'info, Pool>,` }
    ]);
    assert.deepEqual(json.mapped_instructions, [], rule);
  }
});

test("an account that is no guess names the lines that declare it", async () => {
  const { json, body } = await initMoves([{ name: "deposit", account: `token::mint = USDC_MINT,\n        ${OWNED}` }]);
  const { guess, at } = slotOf(json, "deposit", "owner_tokens")!;
  assert.equal(guess, false);
  // The source opens with an empty line: `token::mint` is on line 9, `token::authority` on 10.
  assert.equal(at, "programs/bank/src/lib.rs:10, programs/bank/src/lib.rs:9");
  assert.ok(body.includes(`# from ${at}: the source makes`), body);
  const vault = await init(BANK_IDL, BANK_RS);
  for (const { instruction, accounts } of vault.json.mappings) {
    for (const account of accounts) assert.ok(account.guess || account.at, `${instruction}.${account.slot}`);
  }
});

test("a check of an account's own state does not leave open which account it is, but it makes it a guess", async () => {
  const checked = (rule: string) => ({ accounts: [{ name: "pool" }], fields: `#[account(constraint = ${rule})]\n    pub pool: Account<'info, Pool>,` });
  const move = { name: "deposit", account: `token::mint = USDC_MINT, ${OWNED}` };
  const own = (await initMoves([{ ...move, ...checked("pool.is_open()") }])).json;
  assert.equal(slotOf(own, "deposit", "pool")?.guess, true);
  assert.match(slotOf(own, "deposit", "pool")!.basis, /`pool\.is_open\(\)`/);
  const other = (await initMoves([{ ...move, ...checked("is_ours(&pool)") }])).json;
  assert.match(unmapped(other, "deposit").reason, /`pool` is limited by a constraint init cannot follow \(`is_ours\(&pool\)`/);
});

test("the same seeds under two different accounts are two addresses", async () => {
  const under = (pool: string) => ({
    accounts: [{ name: "pool" }, { name: "pool_vault", writable: true }],
    fields: `#[account(address = ${pool})]\n    pub pool: Account<'info, Pool>,\n    #[account(mut, seeds = [b"vault", pool.key().as_ref()], bump)]\n    pub pool_vault: Account<'info, TokenAccount>,`
  });
  const move = (name: string, pool: string) => ({ name, account: `token::mint = USDC_MINT, ${OWNED}`, ...under(pool) });
  const { json } = await initMoves([move("deposit", "MAIN_POOL"), move("stake", "SIDE_POOL"), move("unstake", "SIDE_POOL")], {
    "constants.rs": `${USDC_CONST}\n${USDC_CONST.replace("USDC_MINT", "MAIN_POOL")}\n${GEM_CONST.replace("GEM_MINT", "SIDE_POOL")}`
  });
  assert.deepEqual(json.mapped_instructions, ["deposit", "stake", "unstake"], JSON.stringify(json.unmapped_instructions));
  const entries = json.mapped_instructions.map((name) => slotOf(json, name, "pool_vault")!.entry);
  assert.notEqual(entries[0], entries[1]);
  assert.equal(entries[1], entries[2]);
});

/** Two instructions that take `slot`, each with its own accounts and constraints: what each says of `slot`, and its entry. */
async function twice(slot: string, fields: [string, string], accounts: [unknown[], unknown[]]) {
  const names = ["deposit", "stake"];
  const { json, body } = await init(
    {
      instructions: names.map((name, at) => ({ name, discriminator: [at + 1], accounts: [{ name: "owner", signer: true }, ...accounts[at]!, { name: slot, writable: true }, { name: "token_program" }], args: [u64("amount")] })),
      accounts: [{ name: "Pool", discriminator: DISCRIMINATOR }],
      types: [{ name: "Pool", type: { kind: "struct", fields: [{ name: "mint", type: "pubkey" }, { name: "usdc", type: "pubkey" }, u64("total")] } }]
    },
    names
      .map((name, at) => {
        const struct = name[0]!.toUpperCase() + name.slice(1);
        return `pub fn ${name}(ctx: Context<${struct}>, amount: u64) -> Result<()> { Ok(()) }\n#[derive(Accounts)]\npub struct ${struct}<'info> {\n    pub owner: Signer<'info>,\n    ${fields[at]}\n    pub token_program: Program<'info, Token>,\n}`;
      })
      .join("\n")
  );
  assert.deepEqual(json.mapped_instructions, names, JSON.stringify(json.unmapped_instructions));
  return { body, of: names.map((name) => slotOf(json, name, slot)!) };
}
const pda = (name: string, ...seeds: unknown[]) => ({ name, writable: true, pda: { seeds } });
const seededBy = (text: string, field: string) => `#[account(mut, seeds = [${text}], bump)]\n    ${field}`;
const MAIN_POOL_FIELD = seededBy('b"pool"', "pub pool: Account<'info, Pool>,");
const VAULT_FIELD = "pub vault: Account<'info, TokenAccount>,";

test("an account reached through a PDA is another one where the seeds are others", async () => {
  const mint = (name: string) => `${seededBy(`b"${name}"`, "pub mint: Account<'info, Mint>,")}\n    ${token(`token::mint = mint, ${OWNED}`)}`;
  const pool = (name: string) => `${seededBy(`b"${name}"`, "pub pool: Account<'info, Pool>,")}\n    ${token(`token::mint = pool.mint, ${OWNED}`)}`;
  const authority = (name: string) =>
    `${MAIN_POOL_FIELD}\n    ${seededBy(`b"${name}"`, "/// CHECK: pda\n    pub authority: UncheckedAccount<'info>,")}\n    #[account(mut, token::mint = pool.usdc, token::authority = authority)]\n    ${VAULT_FIELD}`;
  const listed = (account: string, names: [string, string], ...others: unknown[]) => names.map((name) => [...others, pda(account, seed(name))]) as [unknown[], unknown[]];
  const cases = {
    "mint, seeds in the IDL": () => twice("owner_tokens", [mint("share"), mint("reward")], listed("mint", ["share", "reward"])),
    "mint, seeds in the source alone": () => twice("owner_tokens", [mint("share"), mint("reward")], [[{ name: "mint" }], [{ name: "mint" }]]),
    "the pool that stores the mint": () => twice("owner_tokens", [pool("senior"), pool("junior")], listed("pool", ["senior", "junior"])),
    "the authority": () => twice("vault", [authority("main"), authority("fees")], listed("authority", ["main", "fees"], pda("pool", seed("pool"))))
  };
  for (const [what, run] of Object.entries(cases)) {
    const { of, body } = await run();
    assert.notEqual(of[0]!.entry, of[1]!.entry, what);
    if (what === "mint, seeds in the source alone") assert.match(body, /at a PDA of `b"reward"`, which the IDL leaves out[^\n]*\n\[accounts\.mint_in_stake\]/);
  }
  for (const same of [
    await twice("owner_tokens", [mint("share"), mint("share")], listed("mint", ["share", "share"])),
    await twice("owner_tokens", [pool("senior"), pool("senior")], listed("pool", ["senior", "senior"]))
  ]) {
    assert.equal(same.of[0]!.entry, same.of[1]!.entry);
    assert.deepEqual(same.of.map(({ guess }) => guess), [false, false]);
  }
});

test("what rests on an account the instruction does not fix is a guess", async () => {
  const vault = (constraints: string, pool = MAIN_POOL_FIELD) => `${pool}\n    #[account(mut, ${constraints})]\n    ${VAULT_FIELD}`;
  const OF_POOL = "token::mint = pool.usdc, token::authority = pool";
  const constant = pda("pool", seed("pool"));
  const market = (seeds: string) => seededBy(seeds, "pub pool: Account<'info, Pool>,");
  const cases: Array<[string, string, unknown, RegExp | undefined]> = [
    ["the pool's associated account", vault(OF_POOL.replaceAll("token::", "associated_token::")), constant, undefined],
    ["the address the pool stores", vault("address = pool.usdc"), constant, undefined],
    ["any account of the pool's in that mint", vault(OF_POOL), constant, /any other token account of that mint and authority would pass/],
    ["a mint another token account stores", `${token(`token::mint = pool.usdc, ${OWNED}`)}\n    ${vault('seeds = [b"vault", owner_tokens.mint.as_ref()], bump, token::mint = pool.usdc, token::authority = pool')}`, constant, /the seeds of `vault` take `owner_tokens\.mint`/],
    ["an arg in the vault's seeds", vault(`seeds = [b"vault", &amount.to_le_bytes()], bump, ${OF_POOL}`), constant, /the seeds of `vault` take `&amount\.to_le_bytes\(\)`/],
    ["an arg in the pool's seeds", vault(OF_POOL, market('b"pool", id.as_ref()')), pda("pool", seed("pool"), { kind: "arg", path: "id" }), /the seeds of `pool` take `id`/],
    ["a pool any caller chooses", vault(OF_POOL, "#[account(mut)]\n    pub pool: Account<'info, Pool>,"), { name: "pool", writable: true }, /no constraint fixes which account `pool` is/],
    ["a method of the vault itself", vault(`${OF_POOL}, constraint = vault.is_main()`), constant, /init does not read `vault\.is_main\(\)`/]
  ];
  for (const [what, fields, pool, why] of cases) {
    const [deposit] = (await twice("vault", [fields, fields], [[pool], [pool]])).of;
    assert.equal(deposit!.guess, why !== undefined, `${what}: ${deposit!.basis}`);
    if (why) assert.match(deposit!.basis, why, what);
  }
});

test("a constant of another crate is not the source's constant of that name", async () => {
  for (const [mint, use] of [["ext::USDC_MINT", ""], ["USDC_MINT", "use ext::mints::{USDC_MINT, GEM};"], ["USDC_MINT", "use crate::constants::GEM_MINT as USDC_MINT;"], ["USDC_MINT", "use ext::*;"]] as const) {
    const source = `${use}
pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> { Ok(()) }
#[derive(Accounts)]
pub struct Deposit<'info> {
    pub owner: Signer<'info>,
    ${token(`token::mint = ${mint}, ${OWNED}`)}
    pub token_program: Program<'info, Token>,
}`;
    const idl = { instructions: [{ name: "deposit", discriminator: [1], accounts: [{ name: "owner", signer: true }, { name: "owner_tokens", writable: true }, { name: "token_program" }], args: [u64("amount")] }] };
    const { json } = await init(idl, source, { "constants.rs": `${USDC_CONST}\n${GEM_CONST}` });
    assert.match(unmapped(json, "deposit").reason, /whose address the program's source does not settle/, `${use} ${mint}`);
  }
});

test("what source that may be another program's declares is a guess", async () => {
  const source = `pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> { Ok(()) }
#[derive(Accounts)]
pub struct Deposit<'info> {
    pub owner: Signer<'info>,
    ${token(`token::mint = USDC_MINT, ${OWNED}`)}
    pub token_program: Program<'info, Token>,
}`;
  const idl = { instructions: [{ name: "deposit", discriminator: [1], accounts: [{ name: "owner", signer: true }, { name: "owner_tokens", writable: true }, { name: "token_program" }], args: [u64("amount")] }] };
  for (const folder of ["bank", "other"]) {
    const { json } = await init(idl, source, { "constants.rs": USDC_CONST }, folder);
    for (const slot of ["owner_tokens", "token_program"]) {
      const { guess, basis } = slotOf(json, "deposit", slot)!;
      assert.equal(guess, folder !== "bank", `${folder} ${slot}`);
      if (folder === "other") assert.match(basis, /the source is that of `other`, the only program here, whose name is not the IDL's/);
    }
  }
  // An instruction whose struct is not in the source is not the older one in an unused file.
  const moved = await init(idl, "pub fn deposit(ctx: Context<DepositV2>, amount: u64) -> Result<()> { Ok(()) }", { "constants.rs": USDC_CONST, "old.rs": source });
  assert.match(unmapped(moved.json, "deposit").reason, /take `DepositV2` \(not in this source\) and `Deposit` \(programs\/bank\/src\/old\.rs:3\)|take `Deposit` \(programs\/bank\/src\/old\.rs:\d+\) and `DepositV2` \(not in this source\)/);
});

test("setup is told where a mint must be, and which entries may be one account", async () => {
  const mintAt = (constraint: string) => ({ accounts: [{ name: "mint" }], fields: `${constraint}\n    pub mint: Account<'info, Mint>,` });
  const gapsOf = async (moves: Parameters<typeof initMoves>[0]) => {
    const { cwd, adapterPath, toml } = await initMoves(moves);
    const idlPath = path.join(cwd, "target", "idl", "bank.json");
    const loaded = await loadAdapter(adapterPath);
    assert.ok(loaded.ok);
    const { gaps } = planGenesis(loaded.value.adapter, GenericIdlSchema.parse(JSON.parse(await readFile(idlPath, "utf8"))), await readAnchorProgramFacts(idlPath));
    return { gap: (account: string) => gaps.find((entry) => entry.account === account)?.reason ?? assert.fail(`no gap for ${account}, only ${gaps.map((entry) => entry.account)}`), notes: toml.lineage.inferred_assumptions.join("\n") };
  };
  const mints = `token::mint = mint, ${OWNED}`;
  const fixed = await gapsOf([
    { name: "deposit", account: mints, ...mintAt("#[account(address = USDC_MINT)]") },
    { name: "stake", account: mints, ...mintAt("#[account(address = GEM_MINT)]") }
  ]);
  assert.match(fixed.gap("mint"), /at `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, the `USDC_MINT` the source requires/);
  assert.match(fixed.gap("mint_gem_mint"), /at `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`, the `GEM_MINT`/);
  assert.doesNotMatch(fixed.notes, /are one account/);

  const open = await gapsOf([
    { name: "deposit", account: mints, ...mintAt("") },
    { name: "stake", account: mints, ...mintAt("#[account(address = GEM_MINT)]") }
  ]);
  assert.match(open.gap("mint"), /at a fresh address.*`mint_in_stake` fills the same slot in other instructions: if the program means one account, create it once/);
  assert.match(open.notes, /does not say whether `mint` .* and `mint_in_stake` .* are one account/);
});

test("an account each actor may have one of is not mapped as one all share", async () => {
  const position = seededBy('b"position", owner.key().as_ref()', "pub position: Account<'info, Pool>,");
  const seeds = 'seeds = [b"vault", owner.key().as_ref()], bump';
  const OF_POOL = "token::mint = pool.usdc, token::authority = pool";
  const cases: Array<[string, string, string, RegExp]> = [
    ["an address the actor's own account stores", "vault", `${position}\n    #[account(mut, address = position.mint, ${OF_POOL})]\n    ${VAULT_FIELD}`, /at `position\.mint`, and `position` is the actor's own: whether each actor has one is not declared/],
    ["a mint the actor's own account stores", "vault", `${position}\n    #[account(mut, token::mint = position.mint, token::authority = pool)]\n    ${VAULT_FIELD}`, /at `position\.mint`/],
    ["a vault seeded by the actor", "vault", `#[account(mut, ${seeds}, ${OF_POOL})]\n    ${VAULT_FIELD}`, /seeded by `owner`, the actor's own/],
    ["a mint seeded by the actor", "vault", `#[account(mut, ${seeds})]\n    pub vault: Account<'info, Mint>,`, /is a mint seeded by `owner`/],
    ["a data account seeded by the actor", "vault", `#[account(mut, ${seeds})]\n    pub vault: Account<'info, Ledger>,`, /is a `Ledger` seeded by `owner`/],
    ["one address for every actor's own", "vault", `#[account(mut, address = pool.usdc, ${OWNED})]\n    ${VAULT_FIELD}`, /is a token account of the actor at one address, `pool\.usdc`/]
  ];
  for (const [what, slot, fields, why] of cases) {
    const { json, toml } = await init(
      {
        instructions: [
          {
            name: "deposit",
            discriminator: [1],
            accounts: [{ name: "owner", signer: true }, pda("pool", seed("pool")), ...(fields.includes("position") ? [pda("position", seed("position"), key("owner"))] : []), { name: slot, writable: true }, { name: "token_program" }],
            args: [u64("amount")]
          }
        ],
        accounts: ["Pool", "Ledger"].map((name) => ({ name, discriminator: DISCRIMINATOR })),
        types: [
          { name: "Pool", type: { kind: "struct", fields: [{ name: "mint", type: "pubkey" }, { name: "usdc", type: "pubkey" }] } },
          { name: "Ledger", type: { kind: "struct", fields: [u64("total")] } }
        ]
      },
      `pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> { Ok(()) }\n#[derive(Accounts)]\npub struct Deposit<'info> {\n    pub owner: Signer<'info>,\n    ${MAIN_POOL_FIELD}\n    ${fields}\n    pub token_program: Program<'info, Token>,\n}`
    );
    assert.match(unmapped(json, "deposit").reason, why, what);
    assert.equal(toml.accounts?.[slot], undefined, what);
  }
});

test("a data account only another account's field names is a guess, and its vault with it", async () => {
  const { json, toml } = await init(
    {
      instructions: [
        {
          name: "close",
          discriminator: [1],
          accounts: [{ name: "owner", signer: true }, { name: "market" }, pda("position", seed("position"), key("owner")), { name: "vault", writable: true }, { name: "token_program" }],
          args: [u64("amount")]
        }
      ],
      accounts: ["Market", "Position"].map((name) => ({ name, discriminator: DISCRIMINATOR })),
      types: [
        { name: "Market", type: { kind: "struct", fields: [{ name: "mint", type: "pubkey" }, { name: "vault", type: "pubkey" }, u64("total")] } },
        { name: "Position", type: { kind: "struct", fields: [{ name: "owner", type: "pubkey" }, { name: "market", type: "pubkey" }] } }
      ]
    },
    `pub fn close(ctx: Context<Close>, amount: u64) -> Result<()> { Ok(()) }\n#[derive(Accounts)]\npub struct Close<'info> {\n    pub owner: Signer<'info>,\n    #[account(address = position.market)]\n    pub market: Account<'info, Market>,\n    ${seededBy('b"position", owner.key().as_ref()', "pub position: Account<'info, Position>,")}\n    #[account(mut, address = market.vault, token::mint = market.mint, token::authority = market)]\n    ${VAULT_FIELD}\n    pub token_program: Program<'info, Token>,\n}`
  );
  const market = slotOf(json, "close", "market")!;
  assert.equal(market.guess, true);
  assert.match(market.basis, /whether each actor has one is not declared: init uses one for every actor; it must be `position\.market`/);
  assert.match(market.at!, /lib\.rs:\d+/);
  assert.equal(slotOf(json, "close", "vault")!.guess, true);
  assert.equal(toml.accounts!.market!.kind, "shared");
});

test("an account is declared only if everything it rests on is", async () => {
  const LEDGER = "#[account(mut, address = position.ledger)]\n    pub ledger: Account<'info, Ledger>,";
  const OF_POOL = "token::mint = pool.usdc, token::authority = pool";
  const vault = (constraints: string) => `#[account(mut, ${constraints})]\n    ${VAULT_FIELD}`;
  const mint = (constraints: string) => `#[account(${constraints})]\n    pub mint: Account<'info, Mint>,`;
  const BOOK = "pub book: Account<'info, Book>,";
  const bookOf = seededBy('b"book", ledger.key().as_ref()', BOOK);
  const GUESS = { guess: true, basis: /./ };
  const DECLARED = { guess: false, basis: /./ };
  // Computed from the ledger, whichever that is.
  const DERIVED = { guess: false, basis: /^PDA seeds in the IDL$/ };
  const named = { guess: true, basis: /`ledger` is itself a guess to check/ };
  const positions = { unmapped: /at `position\.vault`, and `position` is the actor's own/ };
  type Expected = { guess: boolean; basis: RegExp } | { unmapped: RegExp };
  const cases: Array<[string, string[], Record<string, Expected>, Array<{ name: string }>?, object[]?]> = [
    ["P1 named by the ledger, which holds it", [LEDGER, vault("address = ledger.vault, token::mint = ledger.mint, token::authority = ledger")], { ledger: GUESS, vault: GUESS }],
    ["P2 named by the ledger, the pool holds it", [LEDGER, vault(`address = ledger.vault, ${OF_POOL}`)], { ledger: GUESS, vault: named }],
    ["P3 seeded by the ledger", [LEDGER, vault(`seeds = [b"v", ledger.key().as_ref()], bump, ${OF_POOL}`)], { ledger: GUESS, vault: named }],
    ["P4 the ledger's associated account", [LEDGER, vault("associated_token::mint = pool.usdc, associated_token::authority = ledger")], { ledger: GUESS, vault: GUESS }],
    ["P5 only its authority is the ledger", [LEDGER, vault("token::mint = pool.usdc, token::authority = ledger")], { ledger: GUESS, vault: GUESS }],
    ["P6 a mint the ledger names", [LEDGER, mint("address = ledger.mint")], { ledger: GUESS, mint: named }],
    ["P7 a data account seeded by the ledger", [LEDGER, bookOf], { ledger: GUESS, book: GUESS }],
    ["P7 the same, seeded in the IDL", [LEDGER, BOOK], { ledger: GUESS, book: DERIVED }, [pda("book", seed("book"), key("ledger"))]],
    ["P8 the vault of an account seeded by the ledger", [LEDGER, bookOf, vault("address = book.vault, token::mint = pool.usdc, token::authority = book")], { book: GUESS, vault: GUESS }],
    ["P8 the same, seeded in the IDL, the pool holds it", [LEDGER, BOOK, vault(`address = book.vault, ${OF_POOL}`)], { vault: { guess: true, basis: /`book` is itself a guess to check/ } }, [pda("book", seed("book"), key("ledger"))]],
    ["P9 the actor's own position names it too", [LEDGER, vault(`address = ledger.vault, constraint = position.vault == vault.key(), ${OF_POOL}`)], { vault: positions }],
    ["P10 the same, the other way round", [LEDGER, vault(`address = position.vault, constraint = ledger.vault == vault.key(), ${OF_POOL}`)], { vault: positions }],
    ["P11 a ledger that stores its owner", [LEDGER, vault(`address = ledger.vault, ${OF_POOL}`)], { ledger: { unmapped: /stores its `trader`/ }, vault: { unmapped: /nothing declares whose `ledger` is/ } }, [], [{ name: "trader", type: "pubkey" }]],
    ["P12 has_one on the ledger", [LEDGER.replace("address = position.ledger", "constraint = position.ledger == ledger.key(), has_one = vault"), vault(OF_POOL)], { ledger: GUESS, vault: named }],
    ["P13 only the position names it", [vault(`address = position.vault, ${OF_POOL}`)], { vault: positions }],
    ["P14 a ledger seeded by the actor", [seededBy('b"l", owner.key().as_ref()', "pub ledger: Account<'info, Ledger>,"), vault(`address = ledger.vault, ${OF_POOL}`)], { ledger: { unmapped: /seeded by `owner`/ }, vault: { unmapped: /nothing declares whose `ledger` is/ } }],
    ["a declared account names it too", [LEDGER, vault(`address = pool.vault, constraint = ledger.vault == vault.key(), ${OF_POOL}`)], { ledger: GUESS, vault: DECLARED }]
  ];
  for (const [what, fields, expected, pdas = [], stored = []] of cases) {
    const body = fields.join("\n    ");
    const slots = ["ledger", "book", "vault", "mint"].filter((slot) => body.includes(`pub ${slot}:`));
    const { json } = await init(
      {
        instructions: [
          {
            name: "deposit",
            discriminator: [1],
            accounts: [
              { name: "owner", signer: true },
              pda("pool", seed("pool")),
              pda("position", seed("position"), key("owner")),
              ...slots.map((slot) => pdas.find(({ name }) => name === slot) ?? { name: slot, writable: true }),
              { name: "token_program" }
            ],
            args: [u64("amount")]
          }
        ],
        accounts: ["Pool", "Position", "Ledger", "Book"].map((name) => ({ name, discriminator: DISCRIMINATOR })),
        types: [
          { name: "Pool", type: { kind: "struct", fields: [{ name: "usdc", type: "pubkey" }, { name: "vault", type: "pubkey" }] } },
          { name: "Position", type: { kind: "struct", fields: ["owner", "ledger", "vault"].map((name) => ({ name, type: "pubkey" })) } },
          { name: "Ledger", type: { kind: "struct", fields: [...stored, { name: "mint", type: "pubkey" }, { name: "vault", type: "pubkey" }, u64("total")] } },
          { name: "Book", type: { kind: "struct", fields: [{ name: "vault", type: "pubkey" }, u64("total")] } }
        ]
      },
      `pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> { Ok(()) }\n#[derive(Accounts)]\npub struct Deposit<'info> {\n    pub owner: Signer<'info>,\n    ${MAIN_POOL_FIELD}\n    ${seededBy('b"position", owner.key().as_ref()', "pub position: Account<'info, Position>,")}\n    ${body}\n    pub token_program: Program<'info, Token>,\n}`
    );
    for (const [slot, how] of Object.entries(expected)) {
      if ("unmapped" in how) {
        assert.match(unmapped(json, "deposit").reason, how.unmapped, `${what}: ${slot}`);
        continue;
      }
      const account = slotOf(json, "deposit", slot);
      assert.equal(account?.guess, how.guess, `${what}: ${slot}`);
      assert.match(account!.basis, how.basis, `${what}: ${slot}`);
    }
  }
});

/** What init says of each account, by slot, whatever order they are listed in. */
const said = (json: AdapterJson, instruction: string): Record<string, Pick<Mapping["accounts"][number], "guess" | "entry" | "basis">> =>
  Object.fromEntries((json.mappings.find((entry) => entry.instruction === instruction)?.accounts ?? []).map(({ slot, guess, entry, basis }) => [slot, { guess, entry, basis }]).sort());

/** Data accounts of one instruction, each with the accounts its `has_one` names. */
type Links = Array<[string, string[]]>;
async function crank(order: Links) {
  const cap = (name: string) => name[0]!.toUpperCase() + name.slice(1);
  const started = Date.now();
  const { json, toml } = await init(
    {
      instructions: [
        { name: "crank", discriminator: [1], accounts: [{ name: "owner", signer: true }, ...order.map(([name]) => ({ name, writable: true }))], args: [u64("amount")] },
        { name: "deposit", discriminator: [2], accounts: [{ name: "owner", signer: true }, pda("pool", seed("pool"))], args: [u64("amount")] }
      ],
      accounts: ["Pool", ...order.map(([name]) => cap(name))].map((name) => ({ name, discriminator: DISCRIMINATOR })),
      types: [["pool", []] as [string, string[]], ...order].map(([name, stores]) => ({ name: cap(name), type: { kind: "struct", fields: [...stores.map((other) => ({ name: other, type: "pubkey" })), u64("total")] } }))
    },
    `pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> { Ok(()) }\n#[derive(Accounts)]\npub struct Deposit<'info> {\n    pub owner: Signer<'info>,\n    ${MAIN_POOL_FIELD}\n}\npub fn crank(ctx: Context<Crank>, amount: u64) -> Result<()> { Ok(()) }\n#[derive(Accounts)]\npub struct Crank<'info> {\n    pub owner: Signer<'info>,\n${order
      .map(([name, stores]) => `    #[account(${["mut", ...stores.map((other) => `has_one = ${other}`)].join(", ")})]\n    pub ${name}: Account<'info, ${cap(name)}>,`)
      .join("\n")}\n}`
  );
  // A second on an idle machine is plenty; tests share theirs.
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
  return { json, toml };
}
const linked = (count: number, stores: (at: number, other: number) => boolean): Links => {
  const names = Array.from({ length: count }, (_, at) => `part${at}`);
  return names.map((name, at) => [name, names.filter((_, other) => stores(at, other))]);
};
const LINKED: Array<[string, Links]> = [
  ["an account that names itself", linked(1, () => true)],
  ["two accounts that name each other", linked(2, (at, other) => at !== other)],
  ["a ring of three", linked(3, (at, other) => other === (at + 1) % 3)],
  ["one account and six that name it back", linked(7, (at, other) => at !== other && (at === 0 || other === 0))],
  ["a chain of eighteen", linked(18, (at, other) => other === at + 1)],
  ["nine accounts, each naming all after it", linked(9, (at, other) => other > at)]
];
for (const [what, links] of LINKED) {
  test(`${what}: init maps them as guesses, in any order`, async () => {
    const found = said((await crank(links)).json, "crank");
    for (const [name] of links) assert.equal(found[name]?.guess, true, name);
    const mapped = (accounts: typeof found) => Object.entries(accounts).map(([slot, { guess, entry }]) => [slot, guess, entry]);
    assert.deepEqual(mapped(said((await crank([...links].reverse())).json, "crank")), mapped(found));
  });
}

test("init gives up on accounts linked in too many ways, and still writes the adapter", async () => {
  const { json, toml } = await crank(linked(14, (at, other) => at !== other));
  assert.match(unmapped(json, "crank").reason, /name each other in more ways than init follows/);
  assert.deepEqual(json.mapped_instructions, ["deposit"]);
  assert.match(toml.lineage.unsupported_fields.join("\n"), /instruction `crank` — its accounts name each other in more ways than init follows: add its `\[instructions\]` entry by hand/);
});

test("what an account is in one instruction says nothing about its name in another", async () => {
  const BOOK = "pub book: Account<'info, Book>,";
  const books = { sweep: `#[account(mut, address = pool.book)]\n    ${BOOK}`, stake: seededBy('b"book", owner.key().as_ref()', BOOK) };
  const struct = (name: string) => name[0]!.toUpperCase() + name.slice(1);
  for (const names of [["sweep", "stake"], ["stake", "sweep"]] as Array<Array<keyof typeof books>>) {
    const { json } = await init(
      {
        instructions: names.map((name, at) => ({
          name,
          discriminator: [at + 1],
          accounts: [{ name: "owner", signer: true }, pda("pool", seed("pool")), { name: "book", writable: true }, { name: "vault", writable: true }, { name: "token_program" }],
          args: [u64("amount")]
        })),
        accounts: ["Pool", "Book"].map((name) => ({ name, discriminator: DISCRIMINATOR })),
        types: [
          { name: "Pool", type: { kind: "struct", fields: ["usdc", "book"].map((name) => ({ name, type: "pubkey" })) } },
          { name: "Book", type: { kind: "struct", fields: [{ name: "vault", type: "pubkey" }, u64("total")] } }
        ]
      },
      names
        .map(
          (name) =>
            `pub fn ${name}(ctx: Context<${struct(name)}>, amount: u64) -> Result<()> { Ok(()) }\n#[derive(Accounts)]\npub struct ${struct(name)}<'info> {\n    pub owner: Signer<'info>,\n    ${MAIN_POOL_FIELD}\n    ${books[name]}\n    #[account(mut, address = book.vault, token::mint = pool.usdc, token::authority = pool)]\n    ${VAULT_FIELD}\n    pub token_program: Program<'info, Token>,\n}`
        )
        .join("\n")
    );
    assert.deepEqual(json.mapped_instructions, ["sweep"], names.join());
    assert.match(unmapped(json, "stake").reason, /`book`/, names.join());
  }
});

test("a rejected adapter does not quote the folder it was made in", async () => {
  const { cwd, body, json } = await init({
    instructions: [{ name: "touch", discriminator: [1], accounts: [{ name: "owner", signer: true }, { name: "pool", writable: true }, { name: "anything" }], args: [u64("amount")] }],
    accounts: [{ name: "Pool", discriminator: DISCRIMINATOR }],
    types: [{ name: "Pool", type: { kind: "struct", fields: [u64("total")] } }]
  });
  assert.equal(json.readiness.status, "rejected");
  assert.ok(![body, ...json.readiness.findings].some((text) => text.includes(cwd)), body.slice(0, 900));
  assert.match(body, /validation failed: \.riptide\/adapters\/bank\.toml: /);
});
