// Two instructions may give one slot name to two accounts: a deposit's
// `owner_tokens` holds USDC, a stake's holds GEM. A mapping says which
// `[accounts]` entry fills its slot: `account_entries = { owner_tokens = "owner_usdc" }`.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { lintAdapter } from "../src/lint/index.js";
import { validateAdapter } from "../src/schemas/adapter.js";
import { readAnchorFacts } from "../src/sim/anchor-source.js";
import { draftRecipe } from "../src/sim/draft-recipe.js";
import { planGenesis } from "../src/sim/genesis.js";
import { GenericIdlSchema } from "../src/sim/idl.js";
import { ambiguouslyBoundObservations, argLiteralProblems, renderExecutor } from "../src/sim/render-flows.js";

const move = (name: string, tag: number) => ({
  name,
  discriminator: Array(8).fill(tag),
  accounts: [{ name: "owner", signer: true }, { name: "bank", writable: true }, { name: "owner_tokens", writable: true }],
  args: [{ name: "amount", type: "u64" }]
});
const RAW_IDL = {
  address: "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS",
  instructions: [
    move("deposit", 1),
    move("stake", 2),
    {
      name: "open_usdc",
      discriminator: Array(8).fill(4),
      accounts: [
        { name: "owner", signer: true },
        { name: "owner_tokens", writable: true, pda: { seeds: [{ kind: "account", path: "owner" }] } }
      ],
      args: []
    }
  ],
  accounts: [{ name: "Bank", discriminator: Array(8).fill(3) }],
  types: [{ name: "Bank", type: { kind: "struct", fields: [{ name: "total", type: "u64" }] } }]
};
const IDL = GenericIdlSchema.parse(RAW_IDL);
const SOURCE = `
pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> { Ok(()) }
pub fn stake(ctx: Context<Stake>, amount: u64) -> Result<()> { Ok(()) }
#[derive(Accounts)]
pub struct Deposit<'info> {
    pub owner: Signer<'info>,
    #[account(mut, token::mint = bank.usdc, token::authority = owner)]
    pub owner_tokens: Account<'info, TokenAccount>,
}
#[derive(Accounts)]
pub struct Stake<'info> {
    pub owner: Signer<'info>,
    #[account(mut, token::mint = bank.gem, token::authority = owner)]
    pub owner_tokens: Account<'info, TokenAccount>,
}`;

const TOKENS = { kind: "agent", space: 165, decoder: "spl_token_account" };

async function load(deposit: Record<string, unknown>, { instructions, ...extra }: Record<string, unknown> = {}) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "riptide-account-entries-"));
  const adapterPath = path.join(cwd, ".riptide", "adapters", "bank.toml");
  await mkdir(path.dirname(adapterPath), { recursive: true });
  await mkdir(path.join(cwd, "target", "idl"), { recursive: true });
  await writeFile(path.join(cwd, "target", "idl", "bank.json"), JSON.stringify(RAW_IDL));
  const raw = {
    protocol: "generic",
    program_so: "target/deploy/bank.so",
    idl_path: "target/idl/bank.json",
    accounts: { bank: { kind: "shared", space: 16 }, owner_tokens: TOKENS, owner_usdc: TOKENS },
    instructions: { deposit: { action: "deposit", amount: "amount", ...deposit }, stake: { action: "stake", amount: "amount" }, ...(instructions as object) },
    state_mapping: { "bank.total": "total" },
    actions: { deposit: { takes: ["amount"] }, stake: { takes: ["amount"] } },
    observations: { total: "uint" },
    personas: { saver: { action_rate_multiplier: 1, action_weights: { deposit: 1, stake: 1 }, triggers: [] } },
    lineage: { idl_source: "target/idl/bank.json", generator: "test", inferred_assumptions: [], unsupported_fields: [] },
    ...extra
  };
  const adapter = validateAdapter(JSON.parse(JSON.stringify(raw)), adapterPath);
  return { adapter, adapterPath, cwd };
}

const rust = (...texts: string[]) => texts.map((text, index) => ({ file: `src/${index}.rs`, text }));

test("each instruction is sent the account its mapping names for the slot", async () => {
  const { adapter, adapterPath, cwd } = await load({ account_entries: { owner_tokens: "owner_usdc" } });
  assert.deepEqual(argLiteralProblems(adapter, IDL), []);
  const executor = renderExecutor(adapter, IDL);
  const sentBy = (name: string) => executor.slice(executor.indexOf(`fn build_${name}`)).match(/owner_tokens: \*self\.(\w+)\.get\(actor\)/)?.[1];
  assert.equal(sentBy("deposit"), "owner_usdc");
  assert.equal(sentBy("stake"), "owner_tokens");
  const lint = await lintAdapter({ adapter, adapterPath, adapterName: "bank", repoRoot: cwd });
  assert.deepEqual(lint.findings.filter((finding) => finding.level === "fail"), []);
});

test("the setup gap of each entry names the mint its own instructions take", async () => {
  const { adapter } = await load({ account_entries: { owner_tokens: "owner_usdc" } });
  const anchor = readAnchorFacts(rust(SOURCE), ["deposit", "stake"]);
  const { gaps } = planGenesis(adapter, IDL, anchor);
  const gap = (account: string) => gaps.find((entry) => entry.account === account)!;
  assert.match(gap("owner_usdc").reason, /for `bank\.usdc`/);
  assert.deepEqual(gap("owner_usdc").instructions, ["deposit"]);
  assert.match(gap("owner_tokens").reason, /for `bank\.gem`/);
  assert.deepEqual(gap("owner_tokens").instructions, ["stake"]);
});

test("a setup gap does not credit one entry with an instruction that creates its slot's namesake", async () => {
  const { adapter } = await load({ account_entries: { owner_tokens: "owner_usdc" } });
  const source = `${SOURCE}
pub fn open_usdc(ctx: Context<OpenUsdc>) -> Result<()> { Ok(()) }
#[derive(Accounts)]
pub struct OpenUsdc<'info> {
    pub owner: Signer<'info>,
    #[account(init, payer = owner, token::mint = bank.usdc, token::authority = owner)]
    pub owner_tokens: Account<'info, TokenAccount>,
}`;
  const { gaps } = planGenesis(adapter, IDL, readAnchorFacts(rust(source), ["deposit", "stake", "open_usdc"]));
  const reason = gaps.find((entry) => entry.account === "owner_tokens")!.reason;
  assert.doesNotMatch(reason, /open_usdc/);
  assert.match(reason, /for `bank\.gem`/);
});

test("a drafted recipe finds the step that creates an entry by the slot it fills", async () => {
  const { adapter } = await load({ account_entries: { owner_tokens: "owner_usdc" } });
  adapter.accounts.owner_usdc!.kind = "shared";
  delete adapter.instructions.stake;
  delete adapter.accounts.owner_tokens;
  assert.match(draftRecipe(adapter, IDL).toml, /role = "owner_usdc"\nfrom = "@open_usdc\.owner_tokens"/);
});

test("a slot the instruction lacks, a signer seat and an undeclared entry are refused by name", async () => {
  await assert.rejects(load({ account_entries: { owner_tokens: "owner_gold" } }), /\[instructions\]\.deposit\.account_entries\.owner_tokens`: `owner_gold` is not declared under `\[accounts\]`/);
  for (const [accounts, code, problem] of [
    [{ owner_token: "owner_usdc" }, "instruction-account-not-in-idl", /names `owner_token`, which is not an account of deposit/],
    [{ owner: "owner_usdc" }, "instruction-account-is-signer", /names `owner`, a signer seat/]
  ] as const) {
    const { adapter, adapterPath, cwd } = await load({ account_entries: accounts });
    assert.match(argLiteralProblems(adapter, IDL).join("\n"), problem);
    const lint = await lintAdapter({ adapter, adapterPath, adapterName: "bank", repoRoot: cwd });
    assert.ok(lint.findings.some((finding) => finding.level === "fail" && finding.code === code), code);
  }
});

test("an entry for a slot the IDL derives is refused, since nothing would read it", async () => {
  // `owner_tokens` of `open_usdc` is a PDA of the owner: its address is settled.
  const { adapter, adapterPath, cwd } = await load(
    {},
    {
      instructions: { open_usdc: { action: "open", account_entries: { owner_tokens: "owner_usdc" } } },
      actions: { deposit: { takes: ["amount"] }, stake: { takes: ["amount"] }, open: { takes: [] } }
    }
  );
  assert.match(
    argLiteralProblems(adapter, IDL).join("\n"),
    /\[instructions\]\.open_usdc\.account_entries names `owner_tokens`, whose address the IDL derives/
  );
  const lint = await lintAdapter({ adapter, adapterPath, adapterName: "bank", repoRoot: cwd });
  assert.ok(lint.findings.some((finding) => finding.level === "fail" && finding.code === "instruction-account-is-derived"));
});

const shared = { kind: "shared", space: 165, decoder: "spl_token_account" };

test("a drafted recipe leaves the choice to you when two entries fill the slot its step creates", async () => {
  const { adapter } = await load(
    { account_entries: { owner_tokens: "owner_usdc" } },
    {
      accounts: { bank: { kind: "shared", space: 16 }, owner_usdc: shared, owner_gem: shared },
      instructions: { stake: { action: "stake", amount: "amount", account_entries: { owner_tokens: "owner_gem" } } }
    }
  );
  const draft = draftRecipe(adapter, IDL);
  assert.doesNotMatch(draft.toml, /role = "owner_(usdc|gem)"/);
  for (const entry of ["owner_usdc", "owner_gem"]) {
    assert.ok(
      draft.decisions.some((decision) => decision.startsWith(`[accounts].${entry}: `) && decision.includes("`@open_usdc.owner_tokens`")),
      draft.decisions.join("\n")
    );
  }
});

test("a drafted recipe finds the producer of an entry under any slot it fills", async () => {
  // One vault: `savings` in one instruction, `owner_tokens` in another. Only the first is created by a step.
  const idl = GenericIdlSchema.parse({
    ...RAW_IDL,
    instructions: [
      ...RAW_IDL.instructions,
      { ...move("save", 5), accounts: [{ name: "owner", signer: true }, { name: "savings", writable: true }] },
      {
        name: "open_savings",
        discriminator: Array(8).fill(6),
        accounts: [{ name: "owner", signer: true }, { name: "savings", writable: true, pda: { seeds: [{ kind: "account", path: "owner" }] } }],
        args: []
      }
    ].filter((entry) => entry.name !== "open_usdc")
  });
  const { adapter } = await load({ account_entries: { owner_tokens: "vault" } }, { accounts: { bank: { kind: "shared", space: 16 }, vault: shared, owner_tokens: TOKENS } });
  adapter.instructions.save = { action: "stake", amount: "amount", args: {}, account_entries: { savings: "vault" } };
  adapter.instructions = { save: adapter.instructions.save, deposit: adapter.instructions.deposit! };
  assert.match(draftRecipe(adapter, idl).toml, /role = "vault"\nfrom = "@open_savings\.savings"/);
});

const recipe = (bindings: unknown[]) => ({
  format: 2,
  state: { "bank.total": "total" },
  state_mapping: undefined,
  genesis: {
    actors: [{ id: "ana", persona: "saver" }, { id: "ben", persona: "saver" }],
    bindings
  }
});
const bindOwnerTokens = (instruction: string, account: string) => ({ actor: "ana", instruction, accounts: { owner_tokens: account } });

test("a recipe binding overrides the entry for its actor, as it overrides the entry of the slot's own name", async () => {
  for (const entry of ["owner_tokens", "owner_usdc"]) {
    const { adapter } = await load({ account_entries: { owner_tokens: entry } }, recipe([bindOwnerTokens("deposit", "ben")]));
    assert.match(
      renderExecutor(adapter, IDL),
      new RegExp(`owner_tokens: sent_account\\(&self\\.bindings, actor, "deposit", "owner_tokens", self\\.${entry}\\.get\\(actor\\)`)
    );
  }
});

test("an observation of an entry reads what the bindings of its own slots give the actor", async () => {
  const { adapter } = await load(
    { account_entries: { owner_tokens: "owner_usdc" } },
    {
      accounts: { bank: { kind: "shared", space: 16 }, owner_tokens: shared, owner_usdc: shared },
      observations: { total: "uint", usdc: { type: "uint", from: "owner_usdc.amount" }, gem: { type: "uint", from: "owner_tokens.amount" } },
      ...recipe([bindOwnerTokens("deposit", "ben"), bindOwnerTokens("stake", "ana")])
    }
  );
  // Two accounts for one slot name, but one for each entry: neither is ambiguous.
  assert.deepEqual(ambiguouslyBoundObservations(adapter, IDL), []);
  const executor = renderExecutor(adapter, IDL);
  for (const [entry, instruction] of [["owner_usdc", "deposit"], ["owner_tokens", "stake"]]) {
    assert.match(executor, new RegExp(`let obs_${entry}_seats: \\[&\\[\\(&str, &str\\)\\]; 2\\] = \\[\\s+&\\[\\("${instruction}", "owner_tokens"\\)\\]`));
  }
});

test("a drafted recipe names the steps to choose from when two create an account of one name", async () => {
  const opens = (name: string, tag: number) => ({
    name,
    discriminator: Array(8).fill(tag),
    accounts: [
      { name: "owner", signer: true },
      { name: "owner_tokens", writable: true, pda: { seeds: [{ kind: "const", value: [tag] }] } },
      { name: `${name}_state`, writable: true, pda: { seeds: [{ kind: "const", value: [tag, tag] }] } }
    ],
    args: []
  });
  const { adapter } = await load({ account_entries: { owner_tokens: "owner_usdc" } }, { accounts: { bank: { kind: "shared", space: 16 }, owner_usdc: shared, open_gem_state: { kind: "shared", space: 8 } } });
  delete adapter.instructions.stake;
  const moves = RAW_IDL.instructions.filter(({ name }) => name === "deposit");
  // `open_gem` is drafted for its state, which must not make its `owner_tokens` the one meant.
  for (const creators of [[opens("open_usdc", 4), opens("open_gem", 5)], [opens("open_gem", 5), opens("open_usdc", 4)]]) {
    const draft = draftRecipe(adapter, GenericIdlSchema.parse({ ...RAW_IDL, instructions: [...moves, ...creators] }));
    assert.match(draft.toml, /role = "open_gem_state"\nfrom = "@open_gem\.open_gem_state"/);
    assert.doesNotMatch(draft.toml, /role = "owner_usdc"|instruction = "open_usdc"/);
    const decision = draft.decisions.find((entry) => entry.startsWith("[accounts].owner_usdc: "));
    for (const choice of ["`@open_usdc.owner_tokens`", "`@open_gem.owner_tokens`"]) assert.ok(decision?.includes(choice), draft.decisions.join("\n"));
  }
});

const observed = (deposit: Record<string, unknown>, bindings: unknown[], extra: Record<string, unknown> = {}) =>
  load(deposit, {
    observations: { total: "uint", usdc: { type: "uint", from: "owner_usdc.amount" }, gem: { type: "uint", from: "owner_tokens.amount" } },
    ...recipe(bindings),
    ...extra
  });

test("an actor's override of its own entry changes what the actor observes, as it changes what is sent", async () => {
  // Ana deposits from a second USDC account: a balance read from her usual one would be one she never spends.
  const { adapter } = await observed({ account_entries: { owner_tokens: "owner_usdc" } }, [bindOwnerTokens("deposit", "ben")]);
  const executor = renderExecutor(adapter, IDL);
  const sent = /owner_tokens: (sent_account\(&self\.bindings, actor, "deposit", "owner_tokens", self\.owner_usdc\.get\(actor\)\.copied\(\)\))/;
  assert.match(executor, sent);
  // One function decides both: the observation asks it about the same seat, for each actor.
  assert.match(executor, /fn watched_account\([\s\S]*?sent_account\(bindings, actor, instruction, slot, export\)/);
  assert.match(executor, /let obs_owner_usdc[\s\S]*?\[\s*&\[\("deposit", "owner_tokens"\)\],\s*&\[\("deposit", "owner_tokens"\)\],?\s*\][\s\S]*?sim\.accounts\.owner_usdc\.try_agent\(idx\)/);
  // The entry no binding overrides is read from its export alone.
  assert.match(executor, /let obs_owner_tokens: BTreeMap<String, Pubkey> =/);
  assert.deepEqual(ambiguouslyBoundObservations(adapter, IDL), []);
});

test("an entry an actor overrides in one instruction and not in another has no one balance to observe", async () => {
  const exported = [{ role: "owner_usdc", from: "@usdc_ata[$actor]", per_actor: true }];
  const withExport = async (account: string) => {
    const { adapter } = await observed({ account_entries: { owner_tokens: "owner_usdc" } }, [bindOwnerTokens("deposit", "ben")], {
      instructions: { stake: { action: "stake", amount: "amount", account_entries: { owner_tokens: "owner_usdc" } } }
    });
    adapter.genesis!.exports = exported as never;
    adapter.genesis!.bindings[0]!.accounts.owner_tokens = account;
    return adapter;
  };
  assert.deepEqual(ambiguouslyBoundObservations(await withExport("ben"), IDL), [
    { role: "owner_usdc", actor: "ana", accounts: [{ instruction: "deposit", account: "ben" }, { instruction: "stake", account: "@usdc_ata[ana]" }] }
  ]);
  assert.deepEqual(ambiguouslyBoundObservations(await withExport("@usdc_ata[ana]"), IDL), [], "the override names the usual account");
  // An action the persona never takes sends nothing, so its account does not count.
  const adapter = await withExport("ben");
  adapter.personas.saver!.action_weights = { deposit: 1 };
  assert.deepEqual(ambiguouslyBoundObservations(adapter, IDL), []);
});
