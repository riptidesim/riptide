// An instruction arg read as `@persona.<key>` must be set, as the right kind,
// by every persona that sends it: the generated reader would otherwise send
// 0, false or the default address without a word.
import test from "node:test";
import assert from "node:assert/strict";

import { GenericIdlSchema } from "../src/sim/idl.js";
import { argLiteralProblems } from "../src/sim/render-flows.js";
import { validateAdapter } from "../src/schemas/adapter.js";

const IDL = GenericIdlSchema.parse({
  address: "UPxp2moQFWsGqfFd3ynqG2W9mj9CTjH68NN2bYUAqV1",
  instructions: [
    {
      name: "deposit_liquidity",
      discriminator: [245, 99, 59, 25, 151, 71, 233, 249],
      accounts: [{ name: "pool", writable: true }, { name: "depositor", writable: true, signer: true }],
      args: [{ name: "amount_a", type: "u64" }, { name: "amount_b", type: "u64" }]
    },
    {
      name: "swap",
      discriminator: [248, 198, 158, 145, 225, 117, 135, 200],
      accounts: [{ name: "pool", writable: true }, { name: "trader", writable: true, signer: true }],
      args: [{ name: "swap_a", type: "bool" }, { name: "input_amount", type: "u64" }, { name: "referrer", type: "pubkey" }]
    }
  ]
});

function adapter(personas: Record<string, unknown>) {
  return validateAdapter(
    {
      protocol: "generic",
      program_so: "out/amm.so",
      idl_path: "out/amm.json",
      accounts: { pool: { kind: "shared", space: 128 } },
      instructions: {
        deposit_liquidity: { action: "deposit", amount: "amount_a", args: { amount_b: "@persona.amount_b" } },
        swap: { action: "swap", amount: "input_amount", args: { swap_a: "@persona.swap_a", referrer: "@persona.referrer" } }
      },
      state_mapping: { "pool.reserve": "reserve" },
      observations: { reserve: "uint" },
      actions: { deposit: { takes: [] }, swap: { takes: [] } },
      personas
    },
    "amm.toml"
  );
}

const REFERRER = "UPxp2moQFWsGqfFd3ynqG2W9mj9CTjH68NN2bYUAqV1";

test("a persona that sends an action without the value its instruction reads is named", () => {
  const problems = argLiteralProblems(
    adapter({
      lp: { action_weights: { deposit: 1 }, persona_args: {} },
      swapper: { action_weights: { swap: 1 }, persona_args: { referrer: REFERRER } }
    }),
    IDL
  );
  assert.deepEqual(problems, [
    "[instructions].deposit_liquidity.args.amount_b reads `@persona.amount_b`, but [personas].lp sends deposit without setting persona_args.amount_b, so every deposit_liquidity it sends would carry 0; set it in [personas].lp.persona_args",
    "[instructions].swap.args.swap_a reads `@persona.swap_a`, but [personas].swapper sends swap without setting persona_args.swap_a, so every swap it sends would carry false; set it in [personas].swapper.persona_args"
  ]);
});

test("a persona value of the wrong kind or range is named; one the persona never sends is not", () => {
  const problems = argLiteralProblems(
    adapter({
      lp: { action_weights: { deposit: 1 }, persona_args: { amount_b: -5 } },
      swapper: { action_weights: { swap: 1 }, persona_args: { swap_a: "yes", referrer: "not-an-address" } },
      // Sends swap only once a trigger boosts it, so its values are checked too.
      watcher: { action_weights: { deposit: 0 }, triggers: [{ if: "reserve < 10", then: "swap", weight_boost: 2 }], persona_args: { swap_a: true, referrer: REFERRER } },
      idle: { action_weights: { swap: 0 }, persona_args: {} }
    }),
    IDL
  );
  assert.deepEqual(problems, [
    "[instructions].deposit_liquidity.args.amount_b reads `@persona.amount_b`: [personas].lp.persona_args.amount_b = -5 does not fit the IDL type u64 (0 to 18446744073709551615)",
    '[instructions].swap.args.swap_a reads `@persona.swap_a`: [personas].swapper.persona_args.swap_a is "yes", not true or false',
    "[instructions].swap.args.referrer reads `@persona.referrer`: [personas].swapper.persona_args.referrer is `not-an-address`, not a base58 address of 32 bytes"
  ]);
});

test("personas that set every value they send pass", () => {
  assert.deepEqual(
    argLiteralProblems(
      adapter({
        lp: { action_weights: { deposit: 1 }, persona_args: { amount_b: 1000000 } },
        swapper: { action_weights: { swap: 1 }, persona_args: { swap_a: true, referrer: REFERRER } }
      }),
      IDL
    ),
    []
  );
});
