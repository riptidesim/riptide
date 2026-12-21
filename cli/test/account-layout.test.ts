// Account field layouts from an IDL: one calculator for every generated file
// that reads account bytes, for both IDL shapes, so an invariant never reads
// the wrong bytes because its field lives under `types` or is narrower than 8.

import test from "node:test";
import assert from "node:assert/strict";

import { AccountLayouts } from "../src/sim/account-layout.js";
import { GenericIdlSchema } from "../src/sim/idl.js";
import { renderSemantics, uncheckedInvariants } from "../src/sim/render-invariants.js";
import { LAYOUT_FIELD_TYPES, SemanticFieldTypeSchema, type Adapter } from "../src/schemas/adapter.js";

/** Anchor 1.x: accounts carry a discriminator, their fields live under `types`. */
const ANCHOR_1 = GenericIdlSchema.parse({
  address: "UPxp2moQFWsGqfFd3ynqG2W9mj9CTjH68NN2bYUAqV1",
  metadata: { name: "swap", version: "0.1.0", spec: "0.1.0" },
  instructions: [],
  accounts: [{ name: "Amm", discriminator: [143, 245, 200, 17, 74, 214, 196, 135] }],
  types: [
    {
      name: "Amm",
      type: {
        kind: "struct",
        fields: [
          { name: "id", type: "pubkey" },
          { name: "admin", type: "pubkey" },
          { name: "fee", type: "u16" },
          { name: "paused", type: "bool" },
          { name: "label", type: "string" },
          { name: "after_label", type: "u64" }
        ]
      }
    }
  ]
});

/** Legacy shape: fields inline on the account, an 8-byte discriminator assumed. */
const LEGACY = GenericIdlSchema.parse({
  version: "0.1.0",
  name: "swap",
  instructions: [],
  accounts: [
    {
      name: "Amm",
      type: { kind: "struct", fields: [{ name: "id", type: "publicKey" }, { name: "fee", type: "u16" }] }
    }
  ]
});

test("account layout: Anchor 1.x fields under types, after the IDL's discriminator", () => {
  const layouts = new AccountLayouts(ANCHOR_1);
  assert.deepEqual(layouts.field("Amm", "fee"), { offset: 72, size: 2, type: "u16" });
  assert.deepEqual(layouts.field("amm", "paused"), { offset: 74, size: 1, type: "bool" });
});

test("account layout: legacy inline fields", () => {
  assert.deepEqual(new AccountLayouts(LEGACY).field("amm", "fee"), { offset: 40, size: 2, type: "u16" });
});

test("account layout: a field after a variable-length one has no fixed offset", () => {
  const layouts = new AccountLayouts(ANCHOR_1);
  assert.equal(layouts.field("Amm", "after_label"), undefined);
  assert.equal(layouts.field("Amm", "missing"), undefined);
  assert.equal(layouts.field("Vault", "fee"), undefined);
});

function ammAdapter(fields: Record<string, string>): Adapter {
  return {
    accounts: { amm: { kind: "shared" } },
    semantics: {
      class: "amm.v1",
      roles: { fee_config: { source: "account.amm", fields } },
      derived: { fee_bps: `fee_config.${Object.keys(fields)[0]}` },
      invariants: [{ name: "fee_bounded", expr: "fee_bps <= 1000", severity: "error" }]
    }
  } as unknown as Adapter;
}

test("the stored type sets the read width, whatever type the role declares", () => {
  const rendered = renderSemantics(ammAdapter({ fee: "u64" }), ANCHOR_1);
  assert.match(rendered, /sim\.world\.read_uint\(&addr, 72, 2\)/);
});

test("generated invariants read a u16 field at its Anchor 1.x offset with a 2-byte read", () => {
  const rendered = renderSemantics(ammAdapter({ fee: "u16" }), ANCHOR_1);
  assert.match(rendered, /sim\.world\.read_uint\(&addr, 72, 2\)/);
  assert.doesNotMatch(rendered, /defaulting to 0/);
  assert.match(rendered, /descriptor\.invariant\("fee_bounded"/);
});

test("an invariant whose field has no layout is not wired, and nothing reads offset 0", () => {
  const rendered = renderSemantics(ammAdapter({ fee_rate: "u16" }), ANCHOR_1);
  assert.doesNotMatch(rendered, /, 0, \d\)/);
  assert.doesNotMatch(rendered, /descriptor\.invariant\("fee_bounded"/);
  assert.match(rendered, /fee_bounded is not checked: it reads amm\.fee_rate/);
});

test("an invariant that reads a role field the adapter never declares is not checked", () => {
  const adapter = ammAdapter({ fee: "u16" });
  adapter.semantics!.derived = { fee_bps: "fee_config.fee_rate" };
  const rendered = renderSemantics(adapter, ANCHOR_1);
  assert.doesNotMatch(rendered, /descriptor\.invariant\("fee_bounded"/);
  assert.match(rendered, /fee_config\.fee_rate \(no such role field in \[semantics\.roles\]\)/);
});

test("sim generate's unchecked list names each invariant it leaves out and why", () => {
  assert.deepEqual(uncheckedInvariants(ammAdapter({ fee: "u16" }), ANCHOR_1), []);
  const unchecked = uncheckedInvariants(ammAdapter({ fee_rate: "u16" }), ANCHOR_1);
  assert.equal(unchecked.length, 1);
  assert.equal(unchecked[0]!.invariant, "fee_bounded");
  assert.match(unchecked[0]!.reason, /it reads amm\.fee_rate, which neither the adapter's decoder nor the IDL/);
});

test("role fields and decoder layouts accept every integer width the readers support", () => {
  for (const type of ["u8", "u16", "u32", "i8", "i16", "i32"]) {
    assert.equal(SemanticFieldTypeSchema.parse(type), type);
    assert.ok((LAYOUT_FIELD_TYPES as readonly string[]).includes(type), type);
  }
});

test("a field an SPL decoder preset does not provide names the fields it does", () => {
  const adapter = {
    accounts: { vault: { kind: "shared", decoder: "spl_token_account" } },
    semantics: {
      class: "amm.v1",
      roles: { reserve: { source: "account.vault", fields: { balance: "u64" } } },
      derived: {},
      invariants: [{ name: "reserve_positive", expr: "reserve.balance > 0", severity: "error" }]
    }
  } as unknown as Adapter;
  const [unchecked] = uncheckedInvariants(adapter, ANCHOR_1);
  assert.match(unchecked!.reason, /the spl_token_account decoder provides only amount; use one of those field names/);
});

test("an invariant input reads a closed account as empty, and fails on an account too short for its layout", () => {
  const rendered = renderSemantics(ammAdapter({ fee: "u16" }), ANCHOR_1);
  assert.doesNotMatch(rendered, /unwrap_or\(0\)/);
  assert.match(rendered, /match sim\.world\.get_account\(&addr\) \{\n\s+None => 0,/);
  assert.match(rendered, /read_uint\(&addr, 72, 2\)\.ok_or_else/);
  assert.match(rendered, /account `amm` \(\{addr\}\) is shorter than 74 bytes, so it is not the account its layout describes/);
});

test("generated invariants are judged one by one: a derived value that fails does not stop the check", () => {
  const rendered = renderSemantics(ammAdapter({ fee: "u16" }), ANCHOR_1);
  assert.doesNotMatch(rendered, /eval_expr\(/);
  assert.match(rendered, /let derived: &\[\(&str, &str\)\] = &\[\n\s+\("fee_bps", "fee_config\.fee"\),\n\s+\];/);
  assert.match(rendered, /check_semantics\(&mut sim\.world, &descriptor, derived, ctx, 0\)/);
  assert.match(rendered, /use riptide_sim::\{FiringCheck, Violation, check_semantics\};/);
});
