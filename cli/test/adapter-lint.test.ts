// The adapter lint checks a mapped instruction's accounts the way the generated
// sim resolves them: a check that disagrees fails adapters that run.

import test from "node:test";
import assert from "node:assert/strict";

import { lintAdapterAgainstJsonIdl, type LintFinding } from "../src/lint/index.js";
import { validateAdapter } from "../src/schemas/adapter.js";

const adapter = validateAdapter(
  {
    protocol: "generic",
    program_so: "out/swap.so",
    idl_path: "out/swap.json",
    accounts: { pool: { kind: "shared", space: 64 } },
    instructions: { deposit_liquidity: { action: "deposit" } },
    state_mapping: { "pool.reserve": "reserve" },
    actions: { deposit: { takes: [] } },
    observations: { reserve: "uint" },
    personas: { lp: { action_rate_multiplier: 1, action_weights: { deposit: 1 }, triggers: [] } }
  },
  "swap.toml"
);

function accountFindings(accounts: Array<{ name: string; signer?: boolean }>): LintFinding[] {
  const findings: LintFinding[] = [];
  lintAdapterAgainstJsonIdl(
    adapter,
    "swap",
    {
      instructions: [{ name: "deposit_liquidity", args: [], accounts }],
      accounts: [],
      typeFieldsByName: new Map()
    },
    findings
  );
  return findings.filter((finding) => finding.code === "instruction-account-not-declared");
}

test("an instruction's first signer is the persona actor whatever its name", () => {
  assert.deepEqual(
    accountFindings([
      { name: "pool" },
      { name: "depositor", signer: true },
      { name: "payer", signer: true },
      { name: "system_program" }
    ]),
    []
  );
});

test("an undeclared account that is neither the actor nor a known program still fails", () => {
  const findings = accountFindings([
    { name: "depositor", signer: true },
    { name: "vault" }
  ]);
  assert.equal(findings.length, 1);
  assert.match(findings[0]!.message, /`vault`/);
});

test("a later signer seat the IDL ties to nothing is the actor too", () => {
  assert.deepEqual(
    accountFindings([
      { name: "depositor", signer: true },
      { name: "fee_payer", signer: true },
    ]),
    []
  );
});

test("a later signer seat tied to stored state needs a binding", () => {
  const findings = accountFindings([
    { name: "depositor", signer: true },
    { name: "manager", signer: true, relations: ["pool"] } as { name: string; signer?: boolean },
  ]);
  assert.equal(findings.length, 1);
  assert.match(findings[0]!.message, /`manager`/);
});
