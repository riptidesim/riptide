// An instruction entry's `requires` makes an action whose required account
// does not exist a skip naming it, instead of a send the program refuses.
import test from "node:test";
import assert from "node:assert/strict";

import { GenericIdlSchema } from "../src/sim/idl.js";
import { argLiteralProblems, renderExecutor } from "../src/sim/render-flows.js";
import { validateAdapter } from "../src/schemas/adapter.js";

const IDL = GenericIdlSchema.parse({
  address: "UPxp2moQFWsGqfFd3ynqG2W9mj9CTjH68NN2bYUAqV1",
  instructions: [
    {
      name: "repay",
      discriminator: [234, 103, 67, 82, 208, 234, 219, 166],
      accounts: [
        { name: "market", writable: true },
        { name: "position", writable: true },
        { name: "borrower", writable: true, signer: true }
      ],
      args: [{ name: "amount", type: "u64" }]
    }
  ]
});

function adapter(requires?: string[]) {
  return validateAdapter(
    {
      protocol: "generic",
      program_so: "out/lend.so",
      idl_path: "out/lend.json",
      accounts: { market: { kind: "shared", space: 128 }, position: { kind: "agent", space: 64 } },
      instructions: { repay: { action: "repay", amount: "amount", ...(requires ? { requires } : {}) } },
      state_mapping: { "market.debt": "debt" },
      observations: { debt: "uint" },
      actions: { repay: { takes: [] } },
      personas: { borrower: { action_rate_multiplier: 1, action_weights: { repay: 1 }, triggers: [] } }
    },
    "lend.toml"
  );
}

test("requires checks each listed account exists before the action is sent", () => {
  const executor = renderExecutor(adapter(["position"]), IDL);
  assert.match(
    executor,
    /riptide_sim::require_account\(world, &builder\.resolved_accounts\(\)\?\.position\.pubkey, "repay", "position"\)\?;\n\s+let instruction = builder\.instruction\(\);/
  );
  // Without it the action is built and sent as before.
  const plain = renderExecutor(adapter(), IDL);
  assert.doesNotMatch(plain, /require_account/);
  assert.deepEqual(argLiteralProblems(adapter(["position"]), IDL), []);
});

test("requires naming an account the instruction does not have is refused before any file is written", () => {
  assert.deepEqual(argLiteralProblems(adapter(["postion"]), IDL), [
    "[instructions].repay.requires names `postion`, which is not an account of repay (it has market, position, borrower)"
  ]);
});

test("an unknown adapter key is refused with the key it was probably meant to be, not silently dropped", () => {
  const raw = (extra: Record<string, unknown>, entry: Record<string, unknown> = {}) => ({
    protocol: "generic",
    program_so: "out/lend.so",
    idl_path: "out/lend.json",
    accounts: { market: { kind: "shared", space: 128 }, position: { kind: "agent", space: 64 } },
    instructions: { repay: { action: "repay", amount: "amount", ...entry } },
    state_mapping: { "market.debt": "debt" },
    observations: { debt: "uint" },
    actions: { repay: { takes: [] } },
    personas: { borrower: { action_rate_multiplier: 1, action_weights: { repay: 1 }, triggers: [] } },
    ...extra
  });
  assert.throws(
    () => validateAdapter(raw({}, { require: ["position"] }), "lend.toml"),
    /`instructions\.repay`: unknown key `require`; did you mean `requires`\?/
  );
  assert.throws(
    () => validateAdapter(raw({ semantic: { roles: {} } }), "lend.toml"),
    /`\(root\)`: unknown key `semantic`; did you mean `semantics`\?/
  );
  assert.throws(() => validateAdapter(raw({ genesis: { steps: [] } }), "lend.toml"), /`genesis`: a recipe needs `format = 2`/);
  // The token-swap dogfood adapter carried exactly this: a persona value outside persona_args, ignored.
  const persona = raw({});
  (persona.personas.borrower as Record<string, unknown>).swap_a = true;
  assert.throws(
    () => validateAdapter(persona, "lend.toml"),
    /`personas\.borrower`: unknown key `swap_a`; a value an instruction reads as `@persona\.swap_a` goes in `persona_args = \{ swap_a = \.\.\. \}`/
  );
});
