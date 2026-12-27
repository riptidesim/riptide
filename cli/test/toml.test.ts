import assert from "node:assert/strict";
import { test } from "node:test";

import { parseToml } from "../src/toml.js";

const FILE = "adapters/amm.toml";

test("an integer too large to read exactly names its place and the quoted form", () => {
  for (const integer of ["9007199254740993", "18446744073709551615", "-9007199254740993"]) {
    assert.throws(
      () => parseToml(`protocol = "generic"\nmin_out = ${integer}\n`, FILE),
      (err: Error) => {
        assert.match(err.message, /^adapters\/amm\.toml:2:11: integer is beyond 9007199254740991/);
        assert.match(err.message, /decimal string, such as "18446744073709551615"/);
        assert.doesNotMatch(err.message, /bigint/);
        return true;
      }
    );
  }
  assert.deepEqual({ ...(parseToml("a = 9007199254740991", FILE) as object) }, { a: 9007199254740991 });
});

test("a repeated key names the file, line and column", () => {
  assert.throws(() => parseToml("space = 8\nspace = 16\n", FILE), /^Error: adapters\/amm\.toml:2:1: TOML error: .*'space'/);
});

test("no TOML document writes to Object.prototype", () => {
  // GHSA-h895-cgqg-jf52: a header that renders like the first key clears its
  // guard, and the date it holds leads to Object.prototype.
  const raw = `"b.c" = 1979-05-27T07:32:00Z
[['"b']]
["b.c"]
__proto__.__proto__.polluted = "yes"
`;
  try {
    assert.throws(() => parseToml(raw, FILE), /^Error: adapters\/amm\.toml:/);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  } finally {
    delete (Object.prototype as Record<string, unknown>).polluted;
  }
});

test("nesting too deep to read is an error naming the file, not a stack overflow", () => {
  assert.throws(() => parseToml(`a = ${"[".repeat(20_000)}`, FILE), /^Error: adapters\/amm\.toml:1:\d+: TOML error: /);
});
