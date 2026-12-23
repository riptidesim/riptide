// Floor Invariants in generated sims: `sim generate --json` names the adapter's
// family and wires each of that family's Floor Invariants into the sim crate's
// invariant check and its Firing Check declarations. Driven through the runner
// against the fixture adapters, plus derivable-adapter variants for the lending
// family and the generic fallback.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { CommandIO } from "../src/contract/index.js";
import { runSimGenerate } from "../src/commands/sim.js";

const FIXTURES = path.resolve(process.cwd(), "..", "fixtures");
const DERIVABLE = path.join(FIXTURES, "auto-genesis", "derivable");

interface FloorInvariants {
  family: string;
  invariants: Array<{ id: string; wired: boolean; expr: string }>;
}

interface Generated {
  floors: FloorInvariants;
  invariantsRs: string;
  violationsRs: string;
}

async function generate(adapter: string): Promise<Generated> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "riptide-floor-"));
  let stdout = "";
  const exitCode = await runSimGenerate(
    { adapter, json: true },
    {
      cwd,
      stdoutWrite: (chunk) => {
        stdout += chunk;
      },
      stderrWrite: () => {}
    } satisfies CommandIO
  );
  const envelope = JSON.parse(stdout) as { ok: boolean; data: { floor_invariants: FloorInvariants } };
  assert.equal(exitCode, 0, stdout);
  assert.equal(envelope.ok, true);
  const src = path.join(cwd, ".riptide", "sim", "src");
  return {
    floors: envelope.data.floor_invariants,
    invariantsRs: await readFile(path.join(src, "semantics.rs"), "utf8"),
    violationsRs: await readFile(path.join(src, "semantics.rs"), "utf8")
  };
}

/** The invariants `semantics.rs` evaluates, by name and expression. */
function checked(invariantsRs: string): Map<string, string> {
  return new Map(
    [...invariantsRs.matchAll(/descriptor\.invariant\("([^"]+)", "((?:[^"\\]|\\.)*)"/g)].map((match) => [
      match[1]!,
      match[2]!
    ])
  );
}

/** The invariants `semantics.rs` declares a Firing Check for. */
function firingChecks(violationsRs: string): string[] {
  return [...violationsRs.matchAll(/FiringCheck::new\(\s+"([^"]+)"/g)].map((match) => match[1]!);
}

/** The derivable fixture adapter with a `[semantics]` block appended, paths made absolute. */
async function derivableWith(semantics: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "riptide-floor-adapter-"));
  const source = (await readFile(path.join(DERIVABLE, "adapter.toml"), "utf8"))
    .replace(/^program_so = "(.+)"$/m, (_, rel: string) => `program_so = ${JSON.stringify(path.join(DERIVABLE, rel))}`)
    .replace(/^idl_path = "(.+)"$/m, (_, rel: string) => `idl_path = ${JSON.stringify(path.join(DERIVABLE, rel))}`)
    .replace(/^\[lineage\][\s\S]*$/m, "");
  const adapter = path.join(dir, "adapter.toml");
  await writeFile(adapter, `${source}\n${semantics}`, "utf8");
  return adapter;
}

const LENDING_SEMANTICS = `[semantics]
class = "lending.v1"

[semantics.roles.position]
source = "account.ledger"
fields.contributed = "u64"

[semantics.roles.reserve]
source = "account.treasury"
fields.total = "u64"

[semantics.roles.oracle]
source = "account.treasury"
fields.contributors = "u64"

[semantics.roles.liquidation_config]
source = "account.treasury"
fields.contributors = "u64"

[semantics.derived]
collateral_value = "reserve.total"
debt_value = "position.contributed"
max_borrow_value = "collateral_value * 8 / 10"
health_factor = "collateral_value / max(debt_value, 1)"
`;

const TOKEN_SEMANTICS = `[semantics]
class = "token.v1"

[semantics.roles.source_account]
source = "account.ledger"
fields.contributed = "u64"

[semantics.roles.destination_account]
source = "account.treasury"
fields.total = "u64"

[semantics.roles.mint]
source = "account.treasury"
fields.contributors = "u64"

[semantics.derived]
source_balance = "source_account.contributed"
destination_balance = "destination_account.total"
mint_supply = "mint.contributors"
`;

test("sim generate --json: each family's Floor Invariants are wired into the generated sim", async () => {
  const cases: Array<[string, string, string[]]> = [
    [path.join(FIXTURES, "adapters", "amm.toml"), "amm", ["constant_product_positive"]],
    [path.join(FIXTURES, "adapters", "perpetuals.toml"), "perps", ["equity_above_maintenance"]],
    [path.join(FIXTURES, "adapters", "liquid-staking.toml"), "lst", ["lst_supply_backed"]],
    [path.join(FIXTURES, "adapters", "stablecoin.toml"), "stablecoin", ["collateral_covers_liabilities"]],
    [await derivableWith(LENDING_SEMANTICS), "lending", ["debt_below_collateral", "debt_below_max_borrow"]],
    [await derivableWith(TOKEN_SEMANTICS), "generic", ["supply_covers_balances"]]
  ];
  for (const [adapter, family, ids] of cases) {
    const { floors, invariantsRs, violationsRs } = await generate(adapter);
    assert.equal(floors.family, family, adapter);
    assert.deepEqual(
      floors.invariants.map((floor) => [floor.id, floor.wired]),
      ids.map((id) => [id, true]),
      family
    );
    const evaluated = checked(invariantsRs);
    for (const floor of floors.invariants) {
      assert.equal(evaluated.get(floor.id), floor.expr, `${family}: semantics.rs does not check ${floor.id}`);
    }
    const declared = firingChecks(violationsRs);
    for (const id of ids) {
      assert.ok(declared.includes(id), `${family}: semantics.rs declares no Firing Check for ${id}`);
    }
    assert.match(violationsRs, /\/\/ Floor Invariant: /);
  }
});

test("sim generate --json: a Floor Invariant's scaffolded violation zeroes a field on the side that must stay larger", async () => {
  // Zeroing the bound (collateral, supply), not the bounded quantity, is what can make the invariant fire.
  for (const [semantics, id] of [
    [LENDING_SEMANTICS, "debt_below_collateral"],
    [LENDING_SEMANTICS, "debt_below_max_borrow"],
    [TOKEN_SEMANTICS, "supply_covers_balances"]
  ]) {
    const { violationsRs } = await generate(await derivableWith(semantics!));
    const check = violationsRs.match(new RegExp(`"${id}",\\s+Violation::zero_field\\(([^,]+),`));
    assert.ok(check, `${id}: no zero_field violation scaffolded`);
    assert.match(check[1]!, /sim\.accounts\.treasury\.get\("treasury"\)/, `${id} zeroes ${check[1]}`);
  }
});

test("sim generate --json: an adapter's own invariant named for a Floor Invariant adapts it rather than duplicating it", async () => {
  const adapter = await derivableWith(
    `${LENDING_SEMANTICS}
[[semantics.invariants]]
name = "debt_below_collateral"
expr = "debt_value * 10000 <= collateral_value * 10000"
severity = "warn"
`
  );
  const { floors, invariantsRs, violationsRs } = await generate(adapter);

  const adapted = floors.invariants.find((floor) => floor.id === "debt_below_collateral");
  assert.deepEqual(adapted, {
    id: "debt_below_collateral",
    wired: true,
    expr: "debt_value * 10000 <= collateral_value * 10000"
  });
  assert.equal(checked(invariantsRs).get("debt_below_collateral"), adapted!.expr);
  assert.equal(firingChecks(violationsRs).filter((id) => id === "debt_below_collateral").length, 1);
  assert.equal([...invariantsRs.matchAll(/descriptor\.invariant\("debt_below_collateral"/g)].length, 1);
});

test("sim generate --json: an adapter with no [semantics] gets the generic Floor Invariant as an unwired Firing Check", async () => {
  const { floors, invariantsRs, violationsRs } = await generate(path.join(DERIVABLE, "adapter.toml"));

  assert.deepEqual(floors, {
    family: "generic",
    invariants: [
      {
        id: "supply_covers_balances",
        wired: false,
        expr: "mint_supply >= source_balance + destination_balance"
      }
    ]
  });
  assert.equal(checked(invariantsRs).size, 0);
  assert.deepEqual(firingChecks(violationsRs), ["supply_covers_balances"]);
  assert.match(violationsRs, /"Floor Invariant not wired"/);
  assert.match(violationsRs, /declare \[semantics\] with class = \\"token\.v1\\"/);
});

test("sim generate --json: [semantics] added after the agent wrote its own invariants reaches the sim", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "riptide-floor-later-"));
  const drive = async (adapter: string) => {
    let stdout = "";
    const exitCode = await runSimGenerate(
      { adapter, json: true },
      { cwd, stdoutWrite: (chunk) => void (stdout += chunk), stderrWrite: () => {} } satisfies CommandIO
    );
    assert.equal(exitCode, 0, stdout);
    return JSON.parse(stdout) as { data: { warnings: string[] } };
  };
  const src = path.join(cwd, ".riptide", "sim", "src");
  await drive(path.join(DERIVABLE, "adapter.toml"));
  const mine = (await readFile(path.join(src, "invariants.rs"), "utf8")).replace(
    "    Ok(())",
    '    sim.world.record_invariant_fire("my_conservation_law");\n    Ok(())'
  );
  await writeFile(path.join(src, "invariants.rs"), mine, "utf8");

  const again = await drive(await derivableWith(TOKEN_SEMANTICS));

  assert.equal(await readFile(path.join(src, "invariants.rs"), "utf8"), mine, "the agent's invariants are kept");
  assert.deepEqual(again.data.warnings, []);
  const semantics = await readFile(path.join(src, "semantics.rs"), "utf8");
  assert.equal(checked(semantics).get("supply_covers_balances"), "mint_supply >= source_balance + destination_balance");

  // Files from before semantics.rs existed are kept, with a warning naming the two calls to add.
  await writeFile(path.join(src, "invariants.rs"), "pub fn check() {}\n", "utf8");
  await writeFile(path.join(src, "violations.rs"), "pub fn declare() {}\n", "utf8");
  const legacy = await drive(await derivableWith(TOKEN_SEMANTICS));
  assert.equal(legacy.data.warnings.length, 1);
  assert.match(legacy.data.warnings[0]!, /crate::semantics::check\(sim\)\?;.*crate::semantics::firing_checks\(sim\)/);
});

test("the invariants stub says when check runs: once, at the end of the run", async () => {
  const { renderInvariants } = await import("../src/sim/render-invariants.js");
  const stub = renderInvariants();
  assert.doesNotMatch(stub, /after every flow/);
  assert.match(stub, /`check` runs at the end of the run, not between flows/);
});
