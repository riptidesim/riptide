// A recipe value the sweep sets must differ between coordinates, or the sweep repeats one setup.
import test from "node:test";
import assert from "node:assert/strict";

import { GenesisSchema } from "../src/schemas/genesis.js";
import { checkSweptValues } from "../src/sim/swept-values.js";


const sweep = { name: "funding", values: [100, 101, 102], seedsPerValue: 1 };
const genesis = (scale: number) =>
  GenesisSchema.parse({
    actors: [{ id: "ben", persona: "taker", lamports: { sweep: "funding", scale: 1_000_000, default: 1 } }],
    fixtures: [
      { id: "b", kind: "mint", decimals: 6 },
      { id: "b_ata", kind: "token_account", mint: "@b", ata: true, owner: "ben", amount: { sweep: "funding", scale, default: 100 } }
    ]
  });

test("a swept recipe value that rounds to one value at every coordinate is named; the axis still varies through another", () => {
  assert.deepEqual(checkSweptValues(genesis(0.01), sweep), {
    constant: [{ where: "fixture b_ata amount", axis: "funding", scale: 0.01, value: 1n, coordinates: [100, 101, 102] }],
    unvaried: []
  });
  // With the actor's lamports fixed, nothing the recipe sets varies with the axis.
  const alone = genesis(0.01);
  alone.actors[0]!.lamports = 1_000_000_000;
  assert.deepEqual(checkSweptValues(alone, sweep).unvaried, ["funding"]);
});

test("a common arg every actor overrides is never sent, so it is not checked", () => {
  const steps = GenesisSchema.parse({
    actors: [{ id: "ana", persona: "maker" }],
    steps: [
      {
        id: "offer",
        instruction: "make_offer",
        for_each: ["ana"],
        args: { amount: { sweep: "funding", scale: 0.01, default: 1 } },
        args_for: { ana: { amount: { sweep: "funding", scale: 10, default: 1 } } }
      }
    ]
  });
  assert.deepEqual(checkSweptValues(steps, sweep), { constant: [], unvaried: [] });
});

test("a swept recipe value the coordinates tell apart, or one on an axis the run does not sweep, is not", () => {
  assert.deepEqual(checkSweptValues(genesis(1), sweep).constant, []);
  assert.deepEqual(checkSweptValues(genesis(0.01), { name: "other", values: [1, 2], seedsPerValue: 1 }).constant, []);
  // 0.29 times 100 is exactly 29, as the runtime computes it, so 0.29 and 0.3 differ.
  assert.deepEqual(checkSweptValues(genesis(100), { name: "funding", values: [0.29, 0.3], seedsPerValue: 1 }).constant, []);
});

test("a sweep value or scale the CLI and the sim could read differently is refused", async () => {
  const { sweepFailures } = await import("../src/sim/manifest.js");
  // JavaScript prints this float as ...0.2 and Rust as ...0.3, so the two would compute different amounts.
  const failures = sweepFailures({ name: "funding", values: [100, 1000000000000000.2] });
  assert.deepEqual(failures.map((finding) => finding.code), ["sweep-value-precision"]);
  assert.match(failures[0]!.message, /has 17 significant digits; a sweep value has at most 15/);
  assert.deepEqual(sweepFailures({ name: "funding", values: [0.29, 1e21, 123456789012345] }), []);
  assert.throws(() => genesis(1.0000000000000002), /at most 15 significant digits/);
  assert.throws(() => genesis(1e40), /too large for u64/);
});

test("a sweep axis name is an identifier, so the CLI and the sim name the same axis", async () => {
  const { sweepFailures } = await import("../src/sim/manifest.js");
  assert.deepEqual(sweepFailures({ name: " y ", values: [1, 2] }).map((finding) => finding.code), ["sweep-axis-name"]);
  assert.deepEqual(
    sweepFailures({ axes: [{ name: "x", values: [1, 2] }, { name: "a=b", values: [1, 2] }] }).map((finding) => finding.path),
    ["sim.sweep.axes[1].name"]
  );
  assert.deepEqual(sweepFailures({ name: "rate_shock_bps", values: [1, 2] }), []);
  for (const name of ["__proto__", "constructor", "toString"]) {
    assert.match(sweepFailures({ name, values: [1, 2] })[0]!.message, /is a name every JavaScript object has/, name);
  }
});
