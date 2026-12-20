// The sim manifest has two readers: `riptide sim lint` here and the runtime's
// strict (deny_unknown_fields) structs in riptide-sim. They drifted twice: a
// key one accepted, the other rejected. The every-key fixtures hold every key
// lint accepts; this test keeps them complete, and the runtime test
// `manifest_parses_every_key_the_cli_lint_accepts` parses them.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import TOML from "toml";

import { SIM_MANIFEST_KEYS } from "../src/sim/manifest.js";

const FIXTURES = ["every-key.toml", "every-key-multi-axis.toml"].map((name) =>
  path.resolve(process.cwd(), "..", "fixtures", "sim-manifest", name)
);

/** Every key under each table path, array-of-tables entries merged into their path. */
function keysByTable(value: unknown, at: string, into: Map<string, Set<string>>): void {
  if (Array.isArray(value)) {
    for (const entry of value) keysByTable(entry, at, into);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const keys = into.get(at) ?? new Set<string>();
  into.set(at, keys);
  for (const [key, child] of Object.entries(value)) {
    keys.add(key);
    const childPath = at === "" ? key : `${at}.${key}`;
    if (childPath in SIM_MANIFEST_KEYS) keysByTable(child, childPath, into);
  }
}

test("the every-key fixtures carry every key sim lint accepts, and no other", () => {
  const found = new Map<string, Set<string>>();
  for (const fixture of FIXTURES) keysByTable(TOML.parse(readFileSync(fixture, "utf8")), "", found);

  for (const [table, accepted] of Object.entries(SIM_MANIFEST_KEYS)) {
    const present = [...(found.get(table) ?? [])].sort();
    assert.deepEqual(
      present,
      [...accepted].sort(),
      `[${table || "top level"}] in fixtures/sim-manifest/every-key*.toml must list exactly the keys lint accepts; ` +
        "add the new key there, then make riptide-sim's manifest structs accept it"
    );
  }
});
