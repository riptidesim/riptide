// An observation the adapter reads from an account (`from = "<role>.<field>"`)
// reaches personas through the generated executor, with no hand-written Rust.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { validateAdapter } from "../src/schemas/adapter.js";
import { GenericIdlSchema } from "../src/sim/idl.js";
import {
  ambiguouslyBoundObservations,
  declaredObservationReads,
  observationTypeMismatch,
  partlyBoundObservations,
  renderExecutor,
  renderRecipeFlows
} from "../src/sim/render-flows.js";
import { parseToml } from "../src/toml.js";

const FIXTURES = path.resolve(process.cwd(), "..", "fixtures");
const ESCROW = path.join(FIXTURES, "recipes", "escrow", "adapter.toml");
const ESCROW_IDL = GenericIdlSchema.parse(JSON.parse(readFileSync(path.join(FIXTURES, "idls", "escrow.json"), "utf8")));

function escrowRaw(): Record<string, Record<string, unknown>> {
  return parseToml(readFileSync(ESCROW, "utf8"), ESCROW) as Record<string, Record<string, unknown>>;
}

test("the executor reads a shared and a per-actor observation from their token accounts", () => {
  const adapter = validateAdapter(escrowRaw(), ESCROW);
  const executor = renderExecutor(adapter, ESCROW_IDL);
  // The vault is one account; each actor reads its own token A account.
  assert.match(executor, /let export = sim\.accounts\.vault\.try_get\("vault"\);/);
  assert.match(executor, /\.filter_map\(\|\(idx, agent\)\| sim\.accounts\.maker_token_account_a\.try_agent\(idx\)\.map\(\|account\| \(agent\.agent_id\.clone\(\), account\)\)\)/);
  // An SPL token account's amount sits at byte 64, eight bytes wide.
  // A closed vault leaves `vault_a` unavailable, so no trigger on it fires; a token
  // account that does not exist reads 0 where the adapter says so (`missing = "zero"`).
  assert.match(executor, /if let Some\(addr\) = obs_vault\.get\(&agent\.agent_id\)\.copied\(\)\.flatten\(\) \{\s+if world\.get_account\(&addr\)\.is_none\(\) \{\s+builder = builder\.unavailable\("vault_a"\);\s+\} else if let Some\(value\) = observed_uint\(world, &addr, 64, 8\) \{\s+builder = builder\.observe\("vault_a", ObservationValue::UInt\(value\)\);/);
  assert.match(executor, /if let Some\(addr\) = obs_maker_token_account_a\.get\(&agent\.agent_id\)\.copied\(\) \{\s+if world\.get_account\(&addr\)\.is_none\(\) \{\s+builder = builder\.observe\("my_a_balance", ObservationValue::UInt\(0\)\);/);
  assert.match(executor, /use riptide_sim::kernel::types::\{[^}]*ObservationValue/);
  // flows.rs hands the declared builder to `observe`, so a later `from` needs no flows.rs change.
  assert.match(renderRecipeFlows(), /let declared = declared_observations\(sim\);\s+drive_personas\(sim, move \|world, agent\| \{\s+let builder = declared\(world, agent\);\s+observe\(world, agent, builder\)/);
});

test("a reader with only shared accounts leaves the deciding agent unused, without a compiler warning", () => {
  const raw = escrowRaw();
  delete raw.observations!.my_a_balance;
  // Without vault and offer bindings, both are read from their exports alone.
  const bindings = raw.genesis!.bindings as Array<{ accounts: Record<string, unknown> }>;
  for (const binding of bindings) {
    delete binding.accounts.vault;
    delete binding.accounts.offer;
  }
  raw.genesis!.bindings = bindings.filter((binding) => Object.keys(binding.accounts).length > 0);
  const executor = renderExecutor(validateAdapter(raw, ESCROW), ESCROW_IDL);
  assert.match(executor, /move \|world, _agent\| \{\s+let mut builder = ObservationBuilder::new\(1\);/);
});

test("an observation whose field no layout places is a named problem, not a zero", () => {
  const raw = escrowRaw();
  raw.observations!.vault_a = { type: "uint", from: "vault.balance" };
  const { reads, problems } = declaredObservationReads(validateAdapter(raw, ESCROW), ESCROW_IDL);
  assert.deepEqual(problems, [
    "[observations].vault_a: it reads vault.balance, but the spl_token_account decoder provides only amount; use one of those field names"
  ]);
  // The others are still read: the per-actor balance and the offer's numeric [observations.auto] fields.
  assert.deepEqual(reads.map((read) => read.name), ["my_a_balance", "offer.bump", "offer.id", "offer.token_b_wanted_amount"]);
});

test("the adapter refuses a from that names no role or is not a number", () => {
  const unknown = escrowRaw();
  unknown.observations!.vault_a = { type: "uint", from: "treasury.amount" };
  assert.throws(() => validateAdapter(unknown, ESCROW), /`\[observations\]\.vault_a\.from`: `treasury` is not an \[accounts\] role/);
  const pubkey = escrowRaw();
  pubkey.observations!.vault_a = { type: "pubkey", from: "vault.owner" };
  assert.throws(() => validateAdapter(pubkey, ESCROW), /an observation read from an account is a number, so its type is `uint` or `int`/);
  const shape = escrowRaw();
  shape.observations!.vault_a = { type: "uint", from: "vault" };
  assert.throws(() => validateAdapter(shape, ESCROW), /write it as `<account role>\.<field>`/);
});

test("`missing` says how a `from` account that does not exist reads, so it needs a `from`", () => {
  const raw = escrowRaw();
  raw.observations!.lonely = { type: "uint", missing: "zero" };
  assert.throws(() => validateAdapter(raw, ESCROW), /`\[observations\]\.lonely\.missing`: .*so it needs a `from`/);
});

test("an observation read from an address field is a named problem, not a number", () => {
  const raw = escrowRaw();
  raw.observations!.vault_a = { type: "uint", from: "offer.maker" };
  const { reads, problems } = declaredObservationReads(validateAdapter(raw, ESCROW), ESCROW_IDL);
  assert.equal(reads.some((read) => read.name === "vault_a"), false);
  assert.deepEqual(problems, ["[observations].vault_a: it reads offer.maker, a pubkey, not an integer: read a numeric field"]);
});

test("a shared role the recipe binds is read, for each actor, from the account its bindings give it", () => {
  const executor = renderExecutor(validateAdapter(escrowRaw(), ESCROW), ESCROW_IDL);
  // Dan is bound to Carla's offer, so his `vault_a` reads Carla's vault, not the exported one of Ana.
  const [makers, takers] = ["refund_offer", "take_offer"].map((instruction) => String.raw`&\[\("${instruction}", "vault"\)\],\s+`);
  assert.match(executor, new RegExp(String.raw`let obs_vault_seats: \[&\[\(&str, &str\)\]; 4\] = \[\s+${makers}${makers}${takers}${takers}\];`));
  assert.match(executor, /watched_account\(&sim\.bindings, actor, seats, export\)/);
  // An actor whose instructions are sent different vaults has no one vault to read.
  assert.match(executor, /if obs_vault\.get\(&agent\.agent_id\) == Some\(&None\) \{\s+builder = builder\.unavailable\("vault_a"\);/);
  // Every actor of the fixture is bound to its own vault, so none reads the export by default.
  assert.deepEqual(partlyBoundObservations(validateAdapter(escrowRaw(), ESCROW), ESCROW_IDL), []);
});

test("an actor whose bindings give an observed shared role two accounts is named, with each", () => {
  const raw = escrowRaw();
  const bindings = raw.genesis!.bindings as Array<{ actor: string; instruction: string; accounts: Record<string, unknown> }>;
  bindings.push({ actor: "carla", instruction: "take_offer", accounts: { offer: "@offer[ana].offer", vault: "@offer[ana].vault" } });
  assert.deepEqual(ambiguouslyBoundObservations(validateAdapter(raw, ESCROW), ESCROW_IDL), [
    {
      role: "offer",
      actor: "carla",
      accounts: [
        { instruction: "refund_offer", account: "@offer[carla].offer" },
        { instruction: "take_offer", account: "@offer[ana].offer" }
      ]
    },
    {
      role: "vault",
      actor: "carla",
      accounts: [
        { instruction: "refund_offer", account: "@offer[carla].vault" },
        { instruction: "take_offer", account: "@offer[ana].vault" }
      ]
    }
  ]);
  // None of the shipped recipes leaves an observation ambiguous or partly bound.
  for (const [recipe, idl] of [["escrow", "escrow"], ["fundraiser", "fundraiser"], ["token-swap", "swap_example"]]) {
    const file = path.join(FIXTURES, "recipes", recipe!, "adapter.toml");
    const adapter = validateAdapter(parseToml(readFileSync(file, "utf8"), file) as Record<string, unknown>, file);
    const parsedIdl = GenericIdlSchema.parse(JSON.parse(readFileSync(path.join(FIXTURES, "idls", `${idl}.json`), "utf8")));
    assert.deepEqual(ambiguouslyBoundObservations(adapter, parsedIdl), [], recipe);
    assert.deepEqual(partlyBoundObservations(adapter, parsedIdl), [], recipe);
  }
});

test("a shared role bound for some actors but not others is named, with the actors reading its export", () => {
  const raw = escrowRaw();
  const bindings = raw.genesis!.bindings as Array<{ actor: string; accounts: Record<string, unknown> }>;
  for (const binding of bindings) if (binding.actor === "carla") delete binding.accounts.vault;
  assert.deepEqual(partlyBoundObservations(validateAdapter(raw, ESCROW), ESCROW_IDL), [{ role: "vault", unbound: ["carla"] }]);
});

test("an observation reads an integer whose sign and width its type holds", () => {
  assert.equal(observationTypeMismatch("uint", "u64"), undefined);
  assert.equal(observationTypeMismatch("int", "u32"), undefined);
  assert.match(observationTypeMismatch("uint", "u128")!, /wider than an observation's 64 bits/);
  assert.match(observationTypeMismatch("int", "i128")!, /wider than an observation's 64 bits/);
  assert.match(observationTypeMismatch("uint", "i64")!, /declare the observation `type = "int"`/);
  assert.match(observationTypeMismatch("int", "u64")!, /declare the observation `type = "uint"`/);
});

test("a second binding of one actor's slot for the same instruction is refused, not silently replaced", () => {
  const raw = escrowRaw();
  const bindings = raw.genesis!.bindings as Array<{ actor: string; instruction: string; accounts: Record<string, unknown> }>;
  bindings.push({ actor: "carla", instruction: "refund_offer", accounts: { vault: "@offer[ana].vault" } });
  assert.throws(
    () => validateAdapter(raw, ESCROW),
    /genesis\.bindings\[\d+\]\.accounts\.vault: genesis\.bindings\[\d+\] already binds `vault` for `carla`'s `refund_offer`/
  );
});
