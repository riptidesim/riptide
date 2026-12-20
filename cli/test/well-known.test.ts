// The TS well-known program ids must be the ones riptide-sim's SPL helpers
// use, which riptide-sim/tests/well_known_programs.rs checks LiteSVM loads.

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { WELL_KNOWN_PUBKEYS } from "../src/sim/well-known.js";

test("well-known SPL program ids match the ids riptide-sim writes as account owners", async () => {
  const splRs = await readFile(path.resolve(process.cwd(), "..", "riptide-sim", "src", "spl.rs"), "utf8");
  for (const name of ["token_program", "token_2022_program", "associated_token_program"]) {
    const address = WELL_KNOWN_PUBKEYS[name]!;
    assert.ok(splRs.includes(`"${address}"`), `${name} = ${address} is not riptide-sim's id`);
  }
});
