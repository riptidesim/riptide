// A recipe value the sweep sets must differ between coordinates, or the sweep repeats one setup.
import test from "node:test";
import assert from "node:assert/strict";

import { GenesisSchema } from "../src/schemas/genesis.js";
import { constantSweptValues } from "../src/sim/swept-values.js";

const sweep = { name: "funding", values: [100, 101, 102], seedsPerValue: 1 };
const genesis = (scale: number) =>
  GenesisSchema.parse({
    actors: [{ id: "ben", persona: "taker", lamports: { sweep: "funding", scale: 1_000_000, default: 1 } }],
    fixtures: [
      { id: "b", kind: "mint", decimals: 6 },
      { id: "b_ata", kind: "token_account", mint: "@b", ata: true, owner: "ben", amount: { sweep: "funding", scale, default: 100 } }
    ]
  });

test("a swept recipe value that rounds to one value at every coordinate is named", () => {
  assert.deepEqual(constantSweptValues(genesis(0.01), sweep), [
    { where: "fixture b_ata amount", axis: "funding", scale: 0.01, value: 1n, coordinates: [100, 101, 102] }
  ]);
});

test("a swept recipe value the coordinates tell apart, or one on an axis the run does not sweep, is not", () => {
  assert.deepEqual(constantSweptValues(genesis(1), sweep), []);
  assert.deepEqual(constantSweptValues(genesis(0.01), { name: "other", values: [1, 2], seedsPerValue: 1 }), []);
  // 0.29 times 100 is exactly 29, as the runtime computes it, so 0.29 and 0.3 differ.
  assert.deepEqual(constantSweptValues(genesis(100), { name: "funding", values: [0.29, 0.3], seedsPerValue: 1 }), []);
});
