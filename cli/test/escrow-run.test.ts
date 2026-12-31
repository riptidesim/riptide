// The escrow example run from its adapter: `refund_offer` takes the maker's own
// offer and `take_offer` someone else's, under one IDL account name. Compiles
// the generated crate and reads the token balances each actor ends with. Skipped
// unless the program has been built: a committed .so is an unreviewable binary.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runSimGenerate, runSimRun } from "../src/commands/sim.js";

const REPO_ROOT = path.resolve(process.cwd(), "..");

const PROGRAM = path.join(REPO_ROOT, "fixtures", "recipes", "escrow", "escrow.so");
const NOT_BUILT =
  !existsSync(PROGRAM) &&
  "escrow program not built. Build it with: " +
    "git clone https://github.com/solana-developers/program-examples && cd program-examples && " +
    "git checkout 2226d1a814693f5306a2e62ba6de01e04ec36542 && cd tokens/escrow/anchor && cargo build-sbf && " +
    `cp target/deploy/escrow.so ${PROGRAM}`;

// Shared with the other fixture crates, so the runtime compiles once.
process.env.CARGO_TARGET_DIR ??= path.join(REPO_ROOT, "target", "sim-fixtures");

/**
 * One flow, recording what each actor observes before it and holds after it.
 * The seed draws the order they act in, so all observe before the first acts:
 * an offer that is taken has nothing left to read.
 */
const FLOWS = `use riptide_sim::anyhow::Result;
use riptide_sim::kernel::types::ObservationValue;
use riptide_sim::spl::associated_token_address;

use crate::executor::{declared_observations, drive_personas};
use crate::Simulation;

pub fn after_genesis(_sim: &mut Simulation) -> Result<()> {
    Ok(())
}

pub fn guided_flow(sim: &mut Simulation) -> Result<()> {
    let declared = declared_observations(sim);
    for agent in &sim.agents {
        let observation = declared(&mut sim.world, agent).build();
        for (key, value) in &observation.custom_observations {
            if let (Some(field), ObservationValue::UInt(value)) = (key.strip_suffix(".token_b_wanted_amount"), value) {
                sim.world.record_metric(&format!("{}_sees_{field}", agent.agent_id), *value as f64);
            }
        }
    }
    drive_personas(sim, move |world, agent| declared(world, agent).build())?;
    let token_program = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA".parse()?;
    let mints = [("a", sim.accounts.token_mint_a.try_get("token_mint_a")), ("b", sim.accounts.token_mint_b.try_get("token_mint_b"))];
    for (agent, actor) in sim.agents.iter().zip(&sim.actors) {
        for (name, mint) in &mints {
            let account = associated_token_address(actor, &mint.expect("the recipe exports both mints"), &token_program);
            let amount = sim.world.read_uint(&account, 64, 8).expect("every actor holds both tokens");
            sim.world.record_metric(&format!("{}_{name}", agent.agent_id), amount as f64);
        }
    }
    Ok(())
}
`;

async function run(name: string, edit: (adapter: string) => string): Promise<{ metrics: Record<string, number>; sent: string[] }> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), `riptide-escrow-${name}-`));
  try {
    await cp(path.join(REPO_ROOT, "fixtures"), path.join(cwd, "fixtures"), { recursive: true });
    // The crate is named after its adapter, and the shared build folder takes a same-named crate as already built.
    const adapter = path.join(cwd, "fixtures", "recipes", "escrow-entries", `escrow-${name}.toml`);
    await writeFile(adapter, edit(await readFile(path.join(path.dirname(adapter), "adapter.toml"), "utf8")));
    let output = "";
    const io = { cwd, stdoutWrite: (chunk: string) => void (output += chunk), stderrWrite: (chunk: string) => void (output += chunk) };
    const sim = path.join(cwd, "sim");
    assert.equal(await runSimGenerate({ adapter, dir: sim, json: true }, io), 0, output);
    await writeFile(path.join(sim, "src", "flows.rs"), FLOWS);
    assert.equal(await runSimRun("sim", { iterations: "1", flows: "1", out: "out", json: true }, io), 0, output);
    const [iteration] = (JSON.parse(await readFile(path.join(cwd, "out", "guided-sim-run.json"), "utf8")) as {
      iterations: Array<{ metrics: Record<string, number>; tx_outcomes: Array<{ ok: boolean; actor?: string; instructions: string[] }> }>;
    }).iterations;
    return {
      metrics: iteration!.metrics,
      sent: iteration!.tx_outcomes.filter((tx) => tx.actor).map((tx) => `${tx.actor} ${tx.instructions.join("+")} ${tx.ok ? "ok" : "refused"}`)
    };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const START = 10_000_000;

/** The run sends each of these once; Carla is the only refunder and Ben the only taker. */
const SENT = ["refunder refund_offer ok", "taker take_offer ok"];

test("escrow: the maker refunds its own offer and the taker takes the other maker's", { skip: NOT_BUILT }, async () => {
  const { metrics: held, sent } = await run("plain", (adapter) => adapter);
  assert.deepEqual(
    { sent: sent.sort(), carla: [held.carla_a, held.carla_b], ana: [held.ana_a, held.ana_b], ben: [held.ben_a, held.ben_b] },
    {
      sent: SENT,
      // Carla has her offer back; Ana is paid for hers, by Ben, who holds what she offered.
      carla: [START, START],
      ana: [START - 1_000_000, START + 2_000_000],
      ben: [START + 1_000_000, START - 2_000_000]
    }
  );
});

test("escrow: a maker bound to another of its offers refunds that one, and observes that one", { skip: NOT_BUILT }, async () => {
  const { metrics: held, sent } = await run("bound", (adapter) =>
    adapter.replace(
      "\n[[genesis.exports]]",
      `
[[genesis.steps]]
id = "spare"
instruction = "make_offer"
for_each = ["carla"]
signers = { maker = "$actor" }
accounts = { token_mint_a = "@a", token_mint_b = "@b" }
args = { id = { gen = "u64", name = "spare_id" }, token_a_offered_amount = 3_000_000, token_b_wanted_amount = 5_000_000 }

[[genesis.bindings]]
actor = "carla"
instruction = "refund_offer"
accounts = { offer = "@spare[carla].offer" }

[[genesis.exports]]`
    )
  );
  assert.deepEqual(
    {
      sent: sent.sort(),
      carla: [held.carla_a, held.carla_b],
      ana: [held.ana_a, held.ana_b],
      ben: [held.ben_a, held.ben_b],
      observed: [held.carla_sees_offer, held.ana_sees_offer]
    },
    {
      sent: SENT,
      // The spare offer came back; Carla's first is still open.
      carla: [START - 1_000_000, START],
      ana: [START - 1_000_000, START + 2_000_000],
      ben: [START + 1_000_000, START - 2_000_000],
      // Carla's observation reads the offer her refund is sent.
      observed: [5_000_000, 2_000_000]
    }
  );
});
