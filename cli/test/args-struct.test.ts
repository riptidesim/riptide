// An Anchor instruction often takes one args struct. An adapter names the
// fields inside it by dotted path: `amount = "args.amount_in"`.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { lintAdapter } from "../src/lint/index.js";
import { validateAdapter } from "../src/schemas/adapter.js";
import { GenericIdlSchema } from "../src/sim/idl.js";
import { argLiteralProblems, renderExecutor } from "../src/sim/render-flows.js";
import { renderTypes } from "../src/sim/render-types.js";
import { planInstructionResolution } from "../src/sim/resolve-plan.js";

const RAW_IDL = {
  address: "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS",
  instructions: [
    {
      name: "swap",
      discriminator: [1, 1, 1, 1, 1, 1, 1, 1],
      accounts: [
        { name: "trader", signer: true },
        { name: "pool", writable: true },
        { name: "ticket", writable: true, pda: { seeds: [{ kind: "arg", path: "args.ticket_id" }] } }
      ],
      args: [{ name: "args", type: { defined: { name: "SwapArgs" } } }, { name: "deadline", type: "i64" }]
    }
  ],
  accounts: [{ name: "Pool", discriminator: [2, 2, 2, 2, 2, 2, 2, 2] }],
  types: [
    { name: "Pool", type: { kind: "struct", fields: [{ name: "reserve", type: "u64" }] } },
    { name: "Side", type: { kind: "enum", variants: [{ name: "Buy" }, { name: "Sell" }] } },
    { name: "Limits", type: { kind: "struct", fields: [{ name: "min_out", type: "u64" }] } },
    {
      name: "SwapArgs",
      type: {
        kind: "struct",
        fields: [
          { name: "amount_in", type: "u64" },
          { name: "limits", type: { defined: { name: "Limits" } } },
          { name: "side", type: { defined: { name: "Side" } } },
          { name: "referrer", type: { option: "pubkey" } },
          { name: "ticket_id", type: "pubkey" }
        ]
      }
    }
  ]
};
const IDL = GenericIdlSchema.parse(RAW_IDL);

const ARGS = {
  "args.limits.min_out": 0,
  "args.side": "Buy",
  "args.referrer": "none",
  "args.ticket_id": "11111111111111111111111111111111",
  deadline: "@persona.deadline"
};

async function load(swap: Record<string, unknown>) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "riptide-args-struct-"));
  const adapterPath = path.join(cwd, ".riptide", "adapters", "swapper.toml");
  await mkdir(path.dirname(adapterPath), { recursive: true });
  await mkdir(path.join(cwd, "target", "idl"), { recursive: true });
  await writeFile(path.join(cwd, "target", "idl", "swapper.json"), JSON.stringify(RAW_IDL));
  const adapter = validateAdapter(
    {
      protocol: "generic",
      program_so: "target/deploy/swapper.so",
      idl_path: "target/idl/swapper.json",
      accounts: { pool: { kind: "shared", space: 16 } },
      instructions: { swap: { action: "swap", ...swap } },
      state_mapping: { "pool.reserve": "reserve" },
      actions: { swap: { takes: [] } },
      observations: { reserve: "uint" },
      personas: { trader: { action_rate_multiplier: 1, action_weights: { swap: 1 }, triggers: [], persona_args: { deadline: 99 } } },
      lineage: { idl_source: "target/idl/swapper.json", generator: "test", inferred_assumptions: [], unsupported_fields: [] }
    },
    adapterPath
  );
  return { adapter, adapterPath, cwd };
}

test("a field inside an args struct carries the runtime amount", async () => {
  const { adapter, adapterPath, cwd } = await load({ amount: "args.amount_in", args: ARGS });
  assert.deepEqual(argLiteralProblems(adapter, IDL), []);
  const executor = renderExecutor(adapter, IDL);
  assert.match(
    executor,
    /args: crate::types::SwapArgs \{ amount_in: amount as u64, limits: crate::types::Limits \{ min_out: 0_u64 \}, side: crate::types::Side::Buy, referrer: None, ticket_id: Pubkey::from_str\([^)]*\)\.expect\("[^"]*"\) \},/
  );
  assert.match(executor, /deadline: self\.persona_int\(actor, "deadline"\) as i64,/);

  const lint = await lintAdapter({ adapter, adapterPath, adapterName: "swapper", repoRoot: cwd });
  assert.deepEqual(lint.findings.filter((finding) => finding.level === "fail"), []);
});

test("every field of an args struct must be given: none is invented", async () => {
  const { "args.limits.min_out": _omitted, ...rest } = ARGS;
  await assert.rejects(load({ amount: "args.amount_in", args: rest }), /`args\.limits\.min_out` is not bound/);
});

test("naming the whole struct, or a field it lacks, is refused with the fields there are", async () => {
  await assert.rejects(load({ amount: "args", args: ARGS }), /arg `args` is not declared[^]*args\.amount_in/);
  await assert.rejects(load({ amount: "args.amount", args: ARGS }), /arg `args\.amount` is not declared[^]*args\.amount_in/);
});

test("a value its field cannot hold is refused before any build", async () => {
  const problems = async (args: Record<string, unknown>, amount = "args.amount_in") =>
    argLiteralProblems((await load({ amount, args })).adapter, IDL).join("\n");
  assert.match(await problems({ ...ARGS, "args.limits.min_out": -1 }), /args\.limits\.min_out = -1 does not fit/);
  assert.match(await problems({ ...ARGS, "args.side": "Hold" }), /args\.side = "Hold" is not a variant of `Side` \("Buy", "Sell"\)/);
  assert.match(await problems({ ...ARGS, "args.referrer": 5 }), /args\.referrer = 5[^]*"none"/);
  const { "args.referrer": _referrer, ...rest } = ARGS;
  assert.match(await problems({ ...rest, "args.amount_in": 1 }, "args.referrer"), /amount names `args\.referrer`/);
});

test("a PDA seeded by a field of the args struct is derived from it", () => {
  const plan = planInstructionResolution(IDL.instructions[0]!, IDL)!;
  assert.deepEqual(plan.free, ["trader", "pool"]);
  assert.match(renderTypes(IDL), /find_program_address\(&\[&self\.data\.args\.ticket_id\.to_bytes\(\)\], &program_id\)/);
});
