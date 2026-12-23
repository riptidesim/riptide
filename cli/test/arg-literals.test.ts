// An instruction argument fixed in the adapter reaches the sim as exactly the
// value written, or `sim generate` refuses it, naming the argument.
import test from "node:test";
import assert from "node:assert/strict";

import { GenericIdlSchema } from "../src/sim/idl.js";
import { argLiteralProblems, renderExecutor } from "../src/sim/render-flows.js";
import { validateAdapter } from "../src/schemas/adapter.js";

const IDL = GenericIdlSchema.parse({
  address: "UPxp2moQFWsGqfFd3ynqG2W9mj9CTjH68NN2bYUAqV1",
  instructions: [
    {
      name: "swap",
      discriminator: [248, 198, 158, 145, 225, 117, 135, 200],
      accounts: [{ name: "pool", writable: true }, { name: "trader", writable: true, signer: true }],
      args: [
        { name: "input_amount", type: "u64" },
        { name: "min_output_amount", type: "u64" },
        { name: "fee_bps", type: "u8" },
        { name: "skew", type: "i64" }
      ]
    }
  ]
});

function adapter(args: Record<string, unknown>) {
  return validateAdapter(
    {
      protocol: "generic",
      program_so: "out/amm.so",
      idl_path: "out/amm.json",
      accounts: { pool: { kind: "shared", space: 128 } },
      instructions: { swap: { action: "swap", amount: "input_amount", args } },
      state_mapping: { "pool.reserve": "reserve" },
      observations: { reserve: "uint" },
      actions: { swap: { takes: [] } },
      personas: { trader: { action_rate_multiplier: 1, action_weights: { swap: 1 }, triggers: [] } }
    },
    "amm.toml"
  );
}

test("a decimal string fixes an integer argument beyond 2^53 exactly", () => {
  const executor = renderExecutor(adapter({ min_output_amount: "18446744073709551615" }), IDL);
  assert.match(executor, /min_output_amount: 18446744073709551615_u64,/);
  assert.deepEqual(argLiteralProblems(adapter({ min_output_amount: "18446744073709551615" }), IDL), []);
});

test("a TOML integer beyond 2^53 is refused when the adapter loads, with the exact spelling to use", () => {
  assert.throws(
    () => adapter({ min_output_amount: 18446744073709551615 }),
    /already rounded it; write the exact value as a decimal string, such as "18446744073709551615"/
  );
});

test("an integer argument that does not fit its IDL type is named before any file is written", () => {
  const problems = argLiteralProblems(
    adapter({ min_output_amount: "18446744073709551616", fee_bps: 300, skew: -5 }),
    IDL
  );
  assert.deepEqual(problems, [
    "[instructions].swap.args.min_output_amount = 18446744073709551616 does not fit the IDL type u64 (0 to 18446744073709551615)",
    "[instructions].swap.args.fee_bps = 300 does not fit the IDL type u8 (0 to 255)"
  ]);
  assert.match(renderExecutor(adapter({ skew: -5 }), IDL), /skew: -5_i64,/);
});
