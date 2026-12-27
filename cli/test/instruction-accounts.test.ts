// The shapes Anchor gives an instruction's accounts beyond a flat list of
// required ones: nested groups, `#[event_cpi]` accounts, optional accounts.

import test from "node:test";
import assert from "node:assert/strict";

import { flattenIdlAccounts } from "../src/sim/instruction-accounts.js";
import { planGenesis } from "../src/sim/genesis.js";
import { GenericIdlSchema } from "../src/sim/idl.js";
import { filledOptionalAccounts, idlForAdapter } from "../src/sim/optional-accounts.js";
import { renderExecutor } from "../src/sim/render-flows.js";
import { renderTypes } from "../src/sim/render-types.js";
import { planInstructionResolution } from "../src/sim/resolve-plan.js";
import { validateAdapter } from "../src/schemas/adapter.js";

const bytes = (text: string) => [...Buffer.from(text)];
const constSeed = (text: string) => ({ kind: "const", value: bytes(text) });

const EVENT_CPI = [
  { name: "event_authority", pda: { seeds: [constSeed("__event_authority")] } },
  { name: "program" }
];

// A lender whose `repay` nests a shared struct, emits events through a CPI and
// takes an optional referrer.
const IDL = GenericIdlSchema.parse({
  address: "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS",
  instructions: [
    {
      name: "repay",
      discriminator: [1, 1, 1, 1, 1, 1, 1, 1],
      accounts: [
        {
          name: "common",
          accounts: [
            { name: "market", writable: true },
            { name: "borrower", signer: true, writable: true },
            { name: "vault", writable: true }
          ]
        },
        { name: "vault" },
        {
          name: "receipt",
          writable: true,
          pda: { seeds: [constSeed("receipt"), { kind: "account", path: "common.market", account: "Common" }, { kind: "account", path: "common.borrower" }] }
        },
        { name: "referral", writable: true, optional: true },
        ...EVENT_CPI
      ],
      args: [{ name: "amount", type: "u64" }]
    }
  ],
  accounts: [{ name: "Market", discriminator: [2, 2, 2, 2, 2, 2, 2, 2] }],
  types: [{ name: "Market", type: { kind: "struct", fields: [{ name: "debt", type: "u64" }] } }]
});
const REPAY = IDL.instructions[0]!;

function repayAdapter(accounts: Record<string, unknown> = {}, mapping: Record<string, unknown> = {}) {
  return validateAdapter(
    {
      protocol: "generic",
      program_so: "out/lender.so",
      idl_path: "out/lender.json",
      accounts: {
        market: { kind: "shared", space: 16 },
        vault: { kind: "shared", space: 165, decoder: "spl_token_account" },
        common_vault: { kind: "shared", space: 165, decoder: "spl_token_account" },
        ...accounts
      },
      instructions: { repay: { action: "repay", amount: "amount", ...mapping } },
      state_mapping: { "market.debt": "debt" },
      actions: { repay: { takes: [] } },
      observations: { debt: "uint" },
      personas: { trader: { action_rate_multiplier: 1, action_weights: { repay: 1 }, triggers: [] } }
    },
    "lender.toml"
  );
}

test("a nested account group keeps every member, in order, under its own name unless it collides", () => {
  assert.deepEqual(
    REPAY.accounts.map((account) => account.name),
    ["market", "borrower", "common_vault", "vault", "receipt", "referral", "event_authority", "program"]
  );
  assert.equal(REPAY.accounts[1]!.signer, true);
});

test("two groups of the same struct keep both sets of members apart", () => {
  const side = (name: string) => ({ name, accounts: [{ name: "mint" }, { name: "vault", pda: { seeds: [{ kind: "account", path: "mint" }] } }] });
  const flat = flattenIdlAccounts([side("base"), side("quote")]);
  assert.deepEqual(flat.map((account) => account.name), ["base_mint", "base_vault", "quote_mint", "quote_vault"]);
  // A path inside a group names that group's own member.
  assert.deepEqual((flat[3]!.pda as { seeds: Array<{ path: string }> }).seeds[0]!.path, "quote_mint");
});

test("a seed that reaches into a group derives from the group's member", () => {
  const plan = planInstructionResolution(REPAY, IDL)!;
  assert.deepEqual(plan.steps.find((step) => step.account === "receipt"), {
    account: "receipt",
    how: "pda",
    seeds: [
      { kind: "const", bytes: bytes("receipt") },
      { kind: "account", account: "market" },
      { kind: "account", account: "borrower" }
    ],
    program: { kind: "self" }
  });
});

test("Anchor's event accounts come from the program id and need no tick-0 setup", () => {
  const plan = planInstructionResolution(REPAY, IDL)!;
  assert.deepEqual(plan.free, ["market", "borrower", "common_vault", "vault", "referral"]);
  assert.deepEqual(plan.steps.at(-1), { account: "program", how: "self_program" });
  assert.match(renderTypes(IDL), /let program = program_id;/);
  const gaps = planGenesis(repayAdapter(), IDL).gaps.map((gap) => gap.account);
  assert.ok(!gaps.includes("event_authority") && !gaps.includes("program"), JSON.stringify(gaps));
});

test("an account merely named `program` is not taken for the program itself", () => {
  const idl = GenericIdlSchema.parse({
    ...IDL,
    instructions: [{ name: "invoke", accounts: [{ name: "caller", signer: true }, { name: "program" }], args: [] }]
  });
  assert.deepEqual(planInstructionResolution(idl.instructions[0]!, idl)!.free, ["caller", "program"]);
});

const LEAVING = repayAdapter({}, { account_entries: {} });
const withDelegate = GenericIdlSchema.parse({
  ...IDL,
  instructions: [{ ...REPAY, accounts: [...REPAY.accounts, { name: "delegate", signer: true, optional: true }] }]
});

test("an instruction with `account_entries` leaves out an undeclared optional account the way Anchor reads it", () => {
  const idl = idlForAdapter(IDL, LEAVING);
  const executor = renderExecutor(LEAVING, idl);
  // Anchor reads the program's own id as `None`; any other address is an account to load.
  assert.match(executor, /referral: self\.program_id,/);
  assert.doesNotMatch(executor, /TODO\(account\): `referral`/);
  assert.match(renderTypes(idl), /referral: AccountMeta \{ pubkey: referral, is_signer: false, is_writable: referral != program_id \}/);
  assert.ok(!planGenesis(LEAVING, idl).gaps.some((gap) => gap.account === "referral"));

  const declared = renderExecutor(repayAdapter({ referral: { kind: "shared", space: 16 } }, { account_entries: {} }), idl);
  assert.match(declared, /referral: self\.referral,/);
});

test("an optional second signer is left out, not signed for by the actor", () => {
  const idl = idlForAdapter(withDelegate, LEAVING);
  assert.match(renderExecutor(LEAVING, idl), /delegate: self\.program_id,/);
  assert.ok(!planGenesis(LEAVING, idl).gaps.some((gap) => gap.account === "delegate"));
  assert.deepEqual(filledOptionalAccounts(idl, LEAVING), []);
});

test("an adapter without `account_entries` sends what 0.13.0 sent for an optional account, and the warning names it", () => {
  const adapter = repayAdapter();
  const idl = idlForAdapter(withDelegate, adapter);
  const executor = renderExecutor(adapter, idl);
  assert.match(executor, /delegate: \*actor,/);
  assert.match(executor, /referral: Pubkey::default\(\),/);
  assert.ok(planGenesis(adapter, idl).gaps.some((gap) => gap.account === "referral"));
  assert.deepEqual(filledOptionalAccounts(idl, adapter), [
    { instruction: "repay", slot: "referral", sent: "the default address" },
    { instruction: "repay", slot: "delegate", sent: "the persona actor" }
  ]);
});

test("legacy `isOptional` marks an account optional too", () => {
  const idl = GenericIdlSchema.parse({ instructions: [{ name: "a", accounts: [{ name: "b", isMut: true, isSigner: false, isOptional: true }] }] });
  const adapter = { instructions: { a: { action: "a", args: {}, account_entries: {} } } };
  assert.equal(idlForAdapter(idl, adapter).instructions[0]!.accounts[0]!.leftOut, true);
});

test("an account seeded by one that is left out is the caller's to pass", () => {
  const idl = GenericIdlSchema.parse({
    ...IDL,
    instructions: [{
      name: "claim",
      accounts: [
        { name: "claimer", signer: true },
        { name: "partner", optional: true },
        { name: "accrual", pda: { seeds: [{ kind: "account", path: "partner" }] } }
      ],
      args: []
    }]
  });
  const free = (mapping: { account_entries?: Record<string, string> }) => {
    const adapted = idlForAdapter(idl, { instructions: { claim: { action: "claim", args: {}, ...mapping } } });
    return planInstructionResolution(adapted.instructions[0]!, adapted)!.free;
  };
  assert.deepEqual(free({ account_entries: {} }), ["claimer", "partner", "accrual"]);
  assert.deepEqual(free({}), ["claimer", "partner"]);
});
