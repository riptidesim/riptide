// The `sim` subcommands under `--json`: one command envelope on stdout,
// and the error shape (code, message, next) on every failure the Skill has
// to repair — a build failure, a lint failure, a missing setup piece.
// Driven through the runners against fixture Workspaces and tiny stand-in
// sim crates.

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { CommandIO } from "../src/contract/index.js";
import {
  runSimDebug,
  runSimFork,
  runSimGenerate,
  runSimLint,
  runSimRefresh,
  runSimRun,
  runSimSurface,
} from "../src/commands/sim.js";
import { proveRun } from "./proven-run.js";
import { changedGenerationInputs, staleGeneration } from "../src/sim/generated-from.js";
import { createHash } from "node:crypto";

const execFileAsync = promisify(execFile);
const cliEntrypoint = path.resolve(process.cwd(), "dist/src/index.js");
const FIXTURES = path.resolve(process.cwd(), "..", "fixtures");
const DERIVABLE_ADAPTER = path.join(FIXTURES, "auto-genesis", "derivable", "adapter.toml");
const GAPS_ADAPTER = path.join(FIXTURES, "auto-genesis", "gaps", "adapter.toml");
const RECIPE_ADAPTER = path.join(FIXTURES, "recipes", "token-swap", "adapter.toml");
const SURFACE_FILES = ["campaign-summary.json", "risk-surface.json", "retention-manifest.json"];

interface Envelope {
  schema_version: string;
  command: string;
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; next: string };
}

interface Driven {
  exitCode: number;
  envelope: Envelope;
  stderr: string;
}

async function drive(
  cwd: string,
  run: (io: Required<CommandIO>) => Promise<number>
): Promise<Driven> {
  let stdout = "";
  let stderr = "";
  const exitCode = await run({
    cwd,
    stdoutWrite: (chunk) => {
      stdout += chunk;
    },
    stderrWrite: (chunk) => {
      stderr += chunk;
    },
  });
  return { exitCode, envelope: JSON.parse(stdout) as Envelope, stderr };
}

function assertSuccess(result: Driven, command: string, exitCode = 0): Record<string, unknown> {
  assert.equal(result.envelope.schema_version, "riptide-command.v1");
  assert.equal(result.envelope.command, command);
  assert.equal(result.envelope.ok, true, JSON.stringify(result.envelope.error));
  assert.equal(result.exitCode, exitCode);
  assert.equal(result.stderr, "");
  return result.envelope.data!;
}

function assertFailure(result: Driven, command: string, code: string, exitCode: number): Envelope {
  assert.equal(result.envelope.schema_version, "riptide-command.v1");
  assert.equal(result.envelope.command, command);
  assert.equal(result.envelope.ok, false);
  assert.equal(result.envelope.error?.code, code, JSON.stringify(result.envelope.error));
  assert.ok(result.envelope.error.message.length > 0);
  assert.doesNotMatch(result.envelope.error.message, /\n/);
  assert.ok(result.envelope.error.next.length > 0);
  assert.equal(result.exitCode, exitCode);
  assert.equal(result.stderr, "");
  return result.envelope;
}

async function tempRepo(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), `riptide-sim-json-${prefix}-`));
}

test("sim --json: every subcommand accepts --json", async () => {
  for (const sub of ["generate", "refresh", "run", "surface", "fork", "lint", "debug"]) {
    const { stdout } = await execFileAsync(process.execPath, [cliEntrypoint, "sim", sub, "--help"]);
    assert.match(stdout, /--json\b/, `sim ${sub} --help lists no --json`);
  }
});

test("sim --json: the CLI writes only the envelope to stdout", async () => {
  const cwd = await tempRepo("cli");
  const result = await execFileAsync(
    process.execPath,
    [cliEntrypoint, "sim", "generate", "--adapter", DERIVABLE_ADAPTER, "--json"],
    { cwd }
  );
  const envelope = JSON.parse(result.stdout) as Envelope;
  assert.equal(envelope.command, "sim generate");
  assert.equal(envelope.ok, true);
  assert.equal(result.stderr, "");
});

// ---------------------------------------------------------------------------
// generate / refresh
// ---------------------------------------------------------------------------

test("sim generate --json: a derived genesis is a success envelope carrying the setup-gaps report", async () => {
  const cwd = await tempRepo("generate");
  const data = assertSuccess(
    await drive(cwd, (io) => runSimGenerate({ adapter: DERIVABLE_ADAPTER, json: true }, io)),
    "sim generate"
  );

  assert.equal(data.dir, path.join(cwd, ".riptide", "sim"));
  assert.equal(data.sim_manifest, path.join(cwd, ".riptide", "sim", "Riptide.toml"));
  assert.equal((data.setup_gaps as { genesis: string }).genesis, "derived");
  assert.ok(existsSync(path.join(cwd, ".riptide", "sim", "src", "flows.rs")));
});

test("sim generate --json: a [genesis] recipe builds src/genesis.rs, which init runs before after_genesis", async () => {
  const cwd = await tempRepo("generate-recipe");
  const data = assertSuccess(
    await drive(cwd, (io) => runSimGenerate({ adapter: RECIPE_ADAPTER, json: true }, io)),
    "sim generate"
  );
  assert.equal((data.setup_gaps as { genesis: string }).genesis, "recipe");
  const src = path.join(cwd, ".riptide", "sim", "src");
  const genesis = await readFile(path.join(src, "genesis.rs"), "utf8");
  assert.match(genesis, /^\/\/ @generated by riptide sim generate/);
  assert.match(genesis, /\.signer\(actor_ana\)\n\s+\.fee_payer\(admin\)\n\s+\.exact_signers\(\)/);
  assert.match(genesis, /expect_account\(&sim\.world, &step_pool_pool_account_a, "@pool\.pool_account_a"\)\.owner\(ExpectedOwner::Token\)\.mint\(&fixture_usdc\)\.amount\(0_u64\)\.check\(\)\?;/);
  assert.match(await readFile(path.join(src, "main.rs"), "utf8"), /genesis::run\(self\)\?;\n\s+flows::after_genesis\(self\)/);
  const flows = await readFile(path.join(src, "flows.rs"), "utf8");
  assert.match(flows, /pub fn after_genesis/);
  assert.doesNotMatch(flows, /pub fn init/);
});

test("sim generate --json: a preserved flows::init beside a recipe is refused before any file is written", async () => {
  const cwd = await tempRepo("generate-recipe-init");
  const src = path.join(cwd, ".riptide", "sim", "src");
  await mkdir(src, { recursive: true });
  const authored = "pub fn init(sim: &mut Simulation) -> Result<()> {\n    Ok(())\n}\n";
  await writeFile(path.join(src, "flows.rs"), authored, "utf8");
  const failure = assertFailure(
    await drive(cwd, (io) => runSimGenerate({ adapter: RECIPE_ADAPTER, json: true }, io)),
    "sim generate",
    "sim_adapter_invalid",
    2
  );
  assert.match(failure.error!.message, /src\/flows\.rs defines flows::init, but this adapter's \[genesis\] recipe builds tick 0/);
  assert.match(failure.error!.next, /move the setup in flows::init into \[\[genesis\.steps\]\]/);
  assert.equal(existsSync(path.join(src, "genesis.rs")), false);
  assert.equal(existsSync(path.join(src, "types.rs")), false, "nothing is written");
  assert.equal(await readFile(path.join(src, "flows.rs"), "utf8"), authored);
});

test("sim generate --json: unresolved genesis seams are a setup-gap failure naming the file to author", async () => {
  const cwd = await tempRepo("generate-gaps");
  const failure = assertFailure(
    await drive(cwd, (io) => runSimGenerate({ adapter: GAPS_ADAPTER, json: true }, io)),
    "sim generate",
    "sim_setup_gaps",
    2
  );

  assert.match(failure.error!.message, /5 unresolved seams: .*accounts\.vault/);
  assert.match(failure.error!.next, /author the unresolved seams .* in \.riptide\/sim\/src\/flows\.rs/);
  assert.match(failure.error!.next, /riptide sim run \.riptide\/sim --json/);
  const gaps = failure.data!.setup_gaps as { genesis: string; gaps: unknown[] };
  assert.equal(gaps.genesis, "gaps");
  assert.equal(gaps.gaps.length, 5);
  assert.ok(existsSync(path.join(cwd, ".riptide", "sim", "setup-gaps.json")));
});

test("sim generate --json: seams already authored in a preserved flows.rs are not a failure", async () => {
  const cwd = await tempRepo("generate-preserved");
  await drive(cwd, (io) => runSimGenerate({ adapter: GAPS_ADAPTER, json: true }, io));

  const data = assertSuccess(
    await drive(cwd, (io) => runSimGenerate({ adapter: GAPS_ADAPTER, json: true }, io)),
    "sim generate"
  );
  assert.equal((data.setup_gaps as { flows_rs: string }).flows_rs, "preserved");
});

test("sim generate and refresh --json: adapter and IDL problems carry a stable code", async () => {
  const cwd = await tempRepo("generate-fail");
  const missing = assertFailure(
    await drive(cwd, (io) => runSimGenerate({ adapter: "missing.toml", json: true }, io)),
    "sim generate",
    "sim_adapter_not_found",
    2
  );
  assert.match(missing.error!.next, /riptide init --json/);

  await mkdir(path.join(cwd, "adapters"), { recursive: true });
  await writeFile(
    path.join(cwd, "adapters", "broken-idl.toml"),
    (await readFile(DERIVABLE_ADAPTER, "utf8")).replace(/^idl_path\s*=.*$/m, 'idl_path = "missing-idl.json"'),
    "utf8"
  );
  assertFailure(
    await drive(cwd, (io) =>
      runSimRefresh({ adapter: path.join(cwd, "adapters", "broken-idl.toml"), json: true }, io)
    ),
    "sim refresh",
    "sim_idl_invalid",
    2
  );
});

test("sim run --json: a crate generated from an adapter that has since changed is refused until refreshed", async () => {
  const cwd = await tempRepo("stale");
  const workspace = path.join(cwd, "derivable");
  await cp(path.dirname(DERIVABLE_ADAPTER), workspace, { recursive: true });
  const adapter = path.join(workspace, "adapter.toml");
  assertSuccess(await drive(cwd, (io) => runSimGenerate({ adapter, json: true }, io)), "sim generate");
  const sim = path.join(cwd, ".riptide", "sim");
  assert.equal(await staleGeneration(sim, ".riptide/sim", cwd), undefined, "a fresh crate is current");
  assert.equal(await changedGenerationInputs(sim), undefined, "an Assessment of its runs finds the adapter unchanged");
  const record = JSON.parse(await readFile(path.join(sim, "generated-from.json"), "utf8")) as { acting_personas: string[] };
  assert.deepEqual(record.acting_personas, ["steady", "churner"], "the personas that can act are recorded for the personas-acted gate");

  const source = await readFile(adapter, "utf8");
  await writeFile(adapter, source.replace("action_weights = { contribute = 1.0, withdraw = 0.2 }", "action_weights = { contribute = 1.0, withdraw = 0.9 }"), "utf8");
  const failure = assertFailure(
    await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io)),
    "sim run",
    "sim_generated_stale",
    2
  );
  assert.match(failure.error!.message, /changed since this crate was generated/);
  // An Assessment of a run made before the edit is refused too, naming the adapter to regenerate from.
  assert.deepEqual(await changedGenerationInputs(sim), {
    reason: "it or the program's IDL changed after the crate was generated",
    adapter: "../../derivable/adapter.toml"
  });
  assert.equal(failure.error!.next, "run `riptide sim refresh --adapter derivable/adapter.toml --dir .riptide/sim --json`, then rerun");

  assertSuccess(await drive(cwd, (io) => runSimRefresh({ adapter, json: true }, io)), "sim refresh");
  assert.equal(await staleGeneration(sim, ".riptide/sim", cwd), undefined, "refresh records the new adapter");
  assert.equal(await changedGenerationInputs(sim), undefined);
});

test("sim refresh --json: a refresh is a success envelope", async () => {
  const cwd = await tempRepo("refresh");
  const data = assertSuccess(
    await drive(cwd, (io) => runSimRefresh({ adapter: DERIVABLE_ADAPTER, json: true }, io)),
    "sim refresh"
  );
  assert.equal(data.dir, path.join(cwd, ".riptide", "sim"));
  assert.equal(data.adapter, DERIVABLE_ADAPTER);
});

// ---------------------------------------------------------------------------
// lint
// ---------------------------------------------------------------------------

test("sim lint --json: a valid manifest is a success envelope with the findings", async () => {
  const cwd = await tempRepo("lint");
  await mkdir(path.join(cwd, ".riptide", "sim"), { recursive: true });
  await writeFile(
    path.join(cwd, ".riptide", "sim", "Riptide.toml"),
    '[sim.sweep]\nname = "shock"\nvalues = [0, 1]\n',
    "utf8"
  );

  const data = assertSuccess(
    await drive(cwd, (io) => runSimLint(".riptide/sim", { json: true }, io)),
    "sim lint"
  );
  assert.equal(data.verdict, "pass");
  assert.deepEqual(
    (data.findings as { code: string }[]).map((finding) => finding.code),
    ["manifest-schema"]
  );
});

test("sim lint --json: a failing manifest names the first repair as next", async () => {
  const cwd = await tempRepo("lint-fail");
  await mkdir(path.join(cwd, ".riptide", "sim"), { recursive: true });
  await writeFile(
    path.join(cwd, ".riptide", "sim", "Riptide.toml"),
    '[[sim.programs]]\naddress = "11111111111111111111111111111111"\nprogram = "missing.so"\nloader = "direct"\n',
    "utf8"
  );

  const failure = assertFailure(
    await drive(cwd, (io) => runSimLint(".riptide/sim", { json: true }, io)),
    "sim lint",
    "sim_lint_failed",
    2
  );
  assert.match(failure.error!.message, /program-file-missing at sim\.programs\[0\]\.program/);
  assert.match(failure.error!.next, /^sim\.programs\[0\]\.program: Build the dependency program/);
  assert.equal(failure.data!.verdict, "fail");
});

test("sim lint --json: a missing manifest points at sim generate", async () => {
  const cwd = await tempRepo("lint-missing");
  const failure = assertFailure(
    await drive(cwd, (io) => runSimLint(".riptide/sim", { json: true }, io)),
    "sim lint",
    "sim_lint_manifest_missing",
    2
  );
  assert.match(failure.error!.next, /riptide sim generate --adapter <adapter> --dir \.riptide\/sim --json/);
});

// ---------------------------------------------------------------------------
// run / debug
// ---------------------------------------------------------------------------

test("sim run --json: a passing run is a success envelope and the crate's output stays off stdout", async () => {
  const cwd = await tempRepo("run");
  await writeCrate(path.join(cwd, ".riptide", "sim"), RUNNING_MAIN);

  const data = assertSuccess(
    await drive(cwd, (io) =>
      runSimRun(".riptide/sim", { flows: "3", out: "out", json: true }, io)
    ),
    "sim run"
  );
  assert.equal(data.crate, path.join(cwd, ".riptide", "sim"));
  assert.equal(data.out, path.join(cwd, "out"));
  assert.equal(data.sweep, null);
  assert.deepEqual(data.run, {
    artifact: path.join(cwd, "out", "guided-sim-run.json"),
    status: "passed",
    base_seed: "ab",
    retained_failing_seed: null,
    totals: null
  });
  assert.deepEqual(data.execution_honesty_warnings, []);
  assert.match(await readFile(path.join(cwd, "out", "rerun.sh"), "utf8"), /riptide sim run .* --flows 3 --out /);
  assert.doesNotMatch(await readFile(path.join(cwd, "out", "rerun.sh"), "utf8"), /--json/);
});

test("sim run --json: a compile error is a build failure carrying the compiler diagnostics", async () => {
  const cwd = await tempRepo("run-build");
  await writeCrate(path.join(cwd, ".riptide", "sim"), "fn main() { let x: u8 = \"nope\"; }\n");

  const result = await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io));
  const failure = assertFailure(result, "sim run", "sim_build_failed", result.exitCode);
  assert.notEqual(result.exitCode, 0);
  assert.match(failure.error!.next, /fix the compiler errors in data\.diagnostics/);
  assert.match(failure.error!.next, /riptide sim run \.riptide\/sim --json/);
  assert.ok(
    (failure.data!.diagnostics as string[]).some((line) => /error\[E0308\]/.test(line)),
    JSON.stringify(failure.data)
  );
});

test("sim run --json: a failing iteration names the seed to replay with sim debug", async () => {
  const cwd = await tempRepo("run-fail");
  await writeCrate(path.join(cwd, ".riptide", "sim"), FAILING_MAIN);

  const failure = assertFailure(
    await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io)),
    "sim run",
    "sim_run_failed",
    1
  );
  assert.equal(failure.data!.failing_seed, "ab12");
  assert.match(failure.error!.message, /seed ab12: invariant solvency failed/);
  assert.match(failure.error!.next, /riptide sim debug \.riptide\/sim --seed ab12 --json/);
  assert.ok((failure.data!.log_tail as string[]).includes("riptide sim: invariant solvency failed"));
});

test("sim run --json: a missing sim crate points at sim generate", async () => {
  const cwd = await tempRepo("run-missing");
  const failure = assertFailure(
    await drive(cwd, (io) => runSimRun(".riptide/sim", { json: true }, io)),
    "sim run",
    "sim_crate_not_found",
    2
  );
  assert.match(failure.error!.next, /riptide sim generate --adapter <adapter> --dir \.riptide\/sim --json/);
});

test("sim debug --json: the replay log is the data, whether the seed passes or fails", async () => {
  const passing = await tempRepo("debug");
  await writeCrate(path.join(passing, ".riptide", "sim"), PASSING_MAIN);
  const passed = assertSuccess(
    await drive(passing, (io) => runSimDebug(".riptide/sim", { seed: "ab", json: true }, io)),
    "sim debug"
  );
  assert.equal(passed.status, "passed");
  assert.equal(passed.seed, "ab");
  assert.ok((passed.log as string[]).includes("tx label=deposit ok=true"));

  const failing = await tempRepo("debug-fail");
  await writeCrate(path.join(failing, ".riptide", "sim"), FAILING_MAIN);
  const failed = assertSuccess(
    await drive(failing, (io) => runSimDebug(".riptide/sim", { seed: "ab12", json: true }, io)),
    "sim debug"
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.failure, "invariant solvency failed");
});

// ---------------------------------------------------------------------------
// surface
// ---------------------------------------------------------------------------

test("sim surface --json: writes the same Engine Output bytes as the human path", async () => {
  const human = await tempRepo("surface-human");
  const agent = await tempRepo("surface-json");
  await writeGuidedSimWorkspace(human);
  await writeGuidedSimWorkspace(agent);

  let humanStderr = "";
  const humanExit = await runSimSurface(
    ".riptide/sim/artifacts/smoke",
    { sim: ".riptide/sim" },
    { cwd: human, stdoutWrite: () => {}, stderrWrite: (chunk) => (humanStderr += chunk) }
  );
  assert.equal(humanExit, 0, humanStderr);

  const data = assertSuccess(
    await drive(agent, (io) =>
      runSimSurface(".riptide/sim/artifacts/smoke", { sim: ".riptide/sim", json: true }, io)
    ),
    "sim surface"
  );
  assert.equal(data.out_dir, path.join(agent, ".riptide"));
  assert.deepEqual(data.files, SURFACE_FILES);
  assert.equal((data.execution_honesty as { status: string }).status, "pass");

  for (const file of SURFACE_FILES) {
    assert.equal(
      await readFile(path.join(agent, ".riptide", file), "utf8"),
      await readFile(path.join(human, ".riptide", file), "utf8"),
      `${file} bytes differ between --json and the human path`
    );
  }
});

test("a sim whose adapter sends a slippage limit of 0 says so in its record and in its surface's summary", async () => {
  const generated = async (args: string, edit = (adapter: string) => adapter) => {
    const cwd = await tempRepo("any-price");
    await cp(FIXTURES, path.join(cwd, "fixtures"), { recursive: true });
    const adapter = path.join(cwd, "fixtures", "recipes", "token-swap", "adapter.toml");
    const source = await readFile(adapter, "utf8");
    assert.match(source, /args = \{ swap_a = "@persona\.swap_a", min_output_amount = 0 \}/);
    await writeFile(adapter, edit(source.replace(", min_output_amount = 0", args).replaceAll("persona_args = { ", "persona_args = { least = 0, ")));
    assertSuccess(await drive(cwd, (io) => runSimGenerate({ adapter, json: true }, io)), "sim generate");
    return (JSON.parse(await readFile(path.join(cwd, ".riptide", "sim", "generated-from.json"), "utf8")) as { any_price: unknown[] }).any_price;
  };
  const swap = [{ instruction: "swap_exact_tokens_for_tokens", action: "swap", args: ["min_output_amount"], personas: ["swapper"] }];
  assert.deepEqual(await generated(", min_output_amount = 0"), swap);
  assert.deepEqual(await generated(', min_output_amount = "@persona.least"'), swap, "and a persona may set it to 0");
  assert.deepEqual(await generated(", min_output_amount = 95"), []);
  // The lp swaps too, with a limit of its own; only the swapper has none.
  assert.deepEqual(
    await generated(', min_output_amount = "@persona.least"', (adapter) =>
      adapter
        .replace("deposit_liquidity = 1.0,", "deposit_liquidity = 1.0, swap = 0.1,")
        .replace("least = 0, amount_b", "least = 95, swap_a = true, amount_b")
    ),
    swap,
    "a persona with a limit is not one that sends it at any price"
  );

  assert.deepEqual(
    await generated(", min_output_amount = 0", (adapter) => adapter.replaceAll("swap_exact_tokens_for_tokens", "Swap-exact-tokens-for-tokens")),
    swap,
    "an instruction the adapter spells another way is recorded by its IDL name, which a transaction carries"
  );

  const summary = async (record: object) => {
    const cwd = await tempRepo("any-price-surface");
    await writeGuidedSimWorkspace(cwd, record);
    assertSuccess(await drive(cwd, (io) => runSimSurface(".riptide/sim/artifacts/smoke", { json: true }, io)), "sim surface");
    return JSON.parse(await readFile(path.join(cwd, ".riptide", "campaign-summary.json"), "utf8")) as Record<string, unknown>;
  };
  assert.deepEqual((await summary({ any_price: swap })).guided_sim_any_price, swap);
  assert.deepEqual((await summary({ any_price: [] })).guided_sim_any_price, [], "none is recorded as none");
  assert.equal("guided_sim_any_price" in (await summary({ any_price: [{ instruction: "swap", action: "swap", args: ["min_out"] }] })), false, "nor one that does not name the personas");
  assert.equal("guided_sim_any_price" in (await summary({})), false, "a crate generated before the record says nothing");
});

test("sim surface --json: a missing run or a missing sweep is a setup failure with the next step", async () => {
  const noRun = await tempRepo("surface-no-run");
  const missingRun = assertFailure(
    await drive(noRun, (io) =>
      runSimSurface(".riptide/sim/artifacts/smoke", { sim: ".riptide/sim", json: true }, io)
    ),
    "sim surface",
    "sim_surface_run_not_found",
    2
  );
  assert.match(missingRun.error!.next, /riptide sim run \.riptide\/sim --out \.riptide\/sim\/artifacts\/smoke --json/);

  const noSweep = await tempRepo("surface-no-sweep");
  await writeGuidedSimWorkspace(noSweep);
  await writeFile(path.join(noSweep, ".riptide", "sim", "Riptide.toml"), "", "utf8");
  const missingSweep = assertFailure(
    await drive(noSweep, (io) =>
      runSimSurface(".riptide/sim/artifacts/smoke", { sim: ".riptide/sim", json: true }, io)
    ),
    "sim surface",
    "sim_surface_sweep_missing",
    2
  );
  assert.match(missingSweep.error!.next, /declare a \[sim\.sweep\] block/);

  await writeFile(path.join(noSweep, ".riptide", "sim", "artifacts", "smoke", "guided-sim-run.json"), "{", "utf8");
  assertFailure(
    await drive(noSweep, (io) =>
      runSimSurface(".riptide/sim/artifacts/smoke", { sim: ".riptide/sim", json: true }, io)
    ),
    "sim surface",
    "sim_surface_run_malformed",
    2
  );
});

test("sim surface attributes a run only to the unchanged crate that produced it", async () => {
  const surface = (cwd: string, options: { sim?: string } = {}) =>
    drive(cwd, (io) => runSimSurface(".riptide/sim/artifacts/smoke", { ...options, json: true }, io));
  const runDir = (cwd: string) => path.join(cwd, ".riptide", "sim", "artifacts", "smoke");

  // Without --sim the crate comes from the provenance, and the summary carries it.
  const proven = await tempRepo("surface-proven");
  await writeGuidedSimWorkspace(proven);
  assertSuccess(await surface(proven), "sim surface");
  const summary = JSON.parse(await readFile(path.join(proven, ".riptide", "campaign-summary.json"), "utf8")) as {
    guided_sim_crate: string;
    guided_sim_provenance: { inputs_sha256: string; run_sha256: string };
  };
  const recorded = JSON.parse(await readFile(path.join(runDir(proven), "run-provenance.json"), "utf8")) as {
    inputs_sha256: string;
    run_sha256: string;
  };
  assert.equal(summary.guided_sim_crate, "sim");
  assert.equal(summary.guided_sim_provenance.inputs_sha256, recorded.inputs_sha256);
  assert.equal(summary.guided_sim_provenance.run_sha256, recorded.run_sha256);

  // A run with no provenance names no crate.
  const bare = await tempRepo("surface-bare");
  await writeGuidedSimWorkspace(bare);
  await rm(path.join(runDir(bare), "run-provenance.json"));
  assert.match(
    assertFailure(await surface(bare), "sim surface", "sim_surface_run_unverified", 2).error!.next,
    /riptide sim run \.riptide\/sim --out \.riptide\/sim\/artifacts\/smoke --json/
  );

  // A run edited after it was written.
  const edited = await tempRepo("surface-edited-run");
  await writeGuidedSimWorkspace(edited);
  await writeFile(path.join(runDir(edited), "guided-sim-run.json"), `${await readFile(path.join(runDir(edited), "guided-sim-run.json"), "utf8")}\n`);
  assert.match(
    assertFailure(await surface(edited), "sim surface", "sim_surface_run_unverified", 2).error!.message,
    /changed after the run wrote it/
  );

  // A run from a runtime that did not record what it loaded, even with valid provenance.
  const oldRuntime = await tempRepo("surface-old-runtime");
  await writeGuidedSimWorkspace(oldRuntime);
  const oldRun = JSON.parse(await readFile(path.join(runDir(oldRuntime), "guided-sim-run.json"), "utf8")) as Record<string, unknown>;
  delete oldRun.snapshots;
  await writeFile(path.join(runDir(oldRuntime), "guided-sim-run.json"), JSON.stringify(oldRun));
  await proveRun(runDir(oldRuntime), path.join(oldRuntime, ".riptide", "sim"), { asWritten: true });
  const oldRefusal = assertFailure(await surface(oldRuntime), "sim surface", "sim_surface_run_unverified", 2).error!;
  assert.match(oldRefusal.message, /does not record the programs and account snapshots it loads/);
  assert.match(oldRefusal.next, /update the crate's riptide-sim dependency/);

  // A snapshot the run loaded, replaced afterwards.
  const replaced = await tempRepo("surface-replaced-snapshot");
  await writeGuidedSimWorkspace(replaced);
  const crateDir = path.join(replaced, ".riptide", "sim");
  await writeFile(path.join(crateDir, "pool.json"), '{"lamports":1}');
  const withSnapshot = JSON.parse(await readFile(path.join(runDir(replaced), "guided-sim-run.json"), "utf8")) as Record<string, unknown>;
  withSnapshot.snapshots = [{ path: "pool.json", sha256: createHash("sha256").update('{"lamports":1}').digest("hex") }];
  await writeFile(path.join(runDir(replaced), "guided-sim-run.json"), JSON.stringify(withSnapshot));
  await proveRun(runDir(replaced), crateDir);
  assertSuccess(await surface(replaced), "sim surface");
  await writeFile(path.join(crateDir, "pool.json"), '{"lamports":2}');
  assert.match(
    assertFailure(await surface(replaced), "sim surface", "sim_surface_run_stale", 2).error!.message,
    /pool\.json changed after this run loaded it/
  );

  // A source compiled in from outside src/, edited after the run.
  const included = await tempRepo("surface-included-source");
  await writeGuidedSimWorkspace(included);
  const includedCrate = path.join(included, ".riptide", "sim");
  await writeFile(path.join(included, ".riptide", "strategy.rs"), "// v1\n");
  const strategy = { path: "../strategy.rs", sha256: createHash("sha256").update("// v1\n").digest("hex") };
  await proveRun(runDir(included), includedCrate, { compiled: [strategy] });
  assertSuccess(await surface(included), "sim surface");
  await writeFile(path.join(included, ".riptide", "strategy.rs"), "// v2\n");
  assert.match(
    assertFailure(await surface(included), "sim surface", "sim_surface_run_stale", 2).error!.message,
    /strategy\.rs changed after this run's sim was compiled from it/
  );

  // A run that swept other axes than the manifest declares.
  const otherAxes = await tempRepo("surface-other-axes");
  await writeGuidedSimWorkspace(otherAxes);
  const otherAxesCrate = path.join(otherAxes, ".riptide", "sim");
  const otherAxesRun = JSON.parse(await readFile(path.join(runDir(otherAxes), "guided-sim-run.json"), "utf8")) as Record<string, unknown>;
  otherAxesRun.sweep_axes = ["rate_shock_bps"];
  await writeFile(path.join(runDir(otherAxes), "guided-sim-run.json"), JSON.stringify(otherAxesRun));
  await proveRun(runDir(otherAxes), otherAxesCrate);
  assertSuccess(await surface(otherAxes), "sim surface");
  otherAxesRun.sweep_axes = ["rate_shock_bps", "y"];
  await writeFile(path.join(runDir(otherAxes), "guided-sim-run.json"), JSON.stringify(otherAxesRun));
  await proveRun(runDir(otherAxes), otherAxesCrate);
  assert.match(
    assertFailure(await surface(otherAxes), "sim surface", "sim_surface_axes_mismatch", 2).error!.message,
    /swept `rate_shock_bps`, `y`, but .*Riptide\.toml declares `rate_shock_bps`/
  );

  // Crate A's run handed to crate B.
  const other = await tempRepo("surface-other-crate");
  await writeGuidedSimWorkspace(other);
  await mkdir(path.join(other, ".riptide", "lending"), { recursive: true });
  await writeFile(
    path.join(other, ".riptide", "lending", "Riptide.toml"),
    await readFile(path.join(other, ".riptide", "sim", "Riptide.toml"))
  );
  assert.match(
    assertFailure(await surface(other, { sim: ".riptide/lending" }), "sim surface", "sim_surface_crate_mismatch", 2).error!.message,
    /the run came from the sim crate at .*\.riptide\/sim, not --sim/
  );

  // The crate's flows changed after the run.
  const stale = await tempRepo("surface-stale");
  await writeGuidedSimWorkspace(stale);
  await mkdir(path.join(stale, ".riptide", "sim", "src"), { recursive: true });
  await writeFile(path.join(stale, ".riptide", "sim", "src", "flows.rs"), "// edited after the run\n");
  assertFailure(await surface(stale), "sim surface", "sim_surface_run_stale", 2);
});

test("sim run and sim surface refuse a sweep that sim lint rejects, instead of ignoring part of it", async () => {
  const cwd = await tempRepo("sweep-invalid");
  await writeGuidedSimWorkspace(cwd);
  // A sweep-level control beside axes: lint fails it; read in part, the donation would lose its adversary control.
  await writeFile(
    path.join(cwd, ".riptide", "sim", "Riptide.toml"),
    [
      "[sim.sweep]",
      'control = "adversary"',
      "seeds_per_value = 2",
      "",
      "[[sim.sweep.axes]]",
      'name = "donation"',
      "values = [0, 10]",
      ""
    ].join("\n"),
    "utf8"
  );
  await writeFile(path.join(cwd, ".riptide", "sim", "Cargo.toml"), '[package]\nname = "sim"\n', "utf8");

  for (const [command, run] of [
    ["sim surface", (io: Parameters<typeof runSimSurface>[2]) =>
      runSimSurface(".riptide/sim/artifacts/smoke", { sim: ".riptide/sim", json: true }, io)],
    ["sim run", (io: Parameters<typeof runSimRun>[2]) => runSimRun(".riptide/sim", { json: true }, io)]
  ] as const) {
    const failure = assertFailure(await drive(cwd, run), command, "sim_sweep_invalid", 2);
    assert.match(failure.error!.message, /sim\.sweep\.control: sim\.sweep\.control applies only to a flat name\/values sweep/);
    assert.match(failure.error!.next, /riptide sim lint/);
  }
});

// ---------------------------------------------------------------------------
// fork / review
// ---------------------------------------------------------------------------

test("sim fork --json: a reused cache is a success envelope; a mismatched cache says to overwrite", async () => {
  const cwd = await tempRepo("fork");
  const address = "11111111111111111111111111111111";
  await writeFile(
    path.join(cwd, "snapshot.json"),
    JSON.stringify({
      pubkey: address,
      account: { lamports: 1, data: ["", "base64"], owner: address, executable: false, rentEpoch: 0 },
    }),
    "utf8"
  );

  const data = assertSuccess(
    await drive(cwd, (io) =>
      runSimFork({ address, cluster: "mainnet", out: "snapshot.json", json: true }, io)
    ),
    "sim fork"
  );
  assert.deepEqual(data, { address, cluster: "mainnet", out: path.join(cwd, "snapshot.json"), reused: true });

  const mismatch = assertFailure(
    await drive(cwd, (io) =>
      runSimFork(
        { address: "Stake11111111111111111111111111111111111111", cluster: "mainnet", out: "snapshot.json", json: true },
        io
      )
    ),
    "sim fork",
    "sim_fork_cache_invalid",
    2
  );
  assert.match(mismatch.error!.next, /--overwrite --json/);

  assertFailure(
    await drive(cwd, (io) =>
      runSimFork({ address, cluster: "http://127.0.0.1:9", out: "fresh.json", json: true }, io)
    ),
    "sim fork",
    "sim_fork_fetch_failed",
    2
  );
});

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

/** Writes the run document `--out` asks for, as the runner does. */
const RUNNING_MAIN = [
  "fn main() {",
  '    eprintln!("riptide sim iteration=0 seed=ab");',
  "    let args: Vec<String> = std::env::args().collect();",
  '    let out = &args[args.iter().position(|arg| arg == "--out").unwrap() + 1];',
  '    std::fs::write(format!("{out}/guided-sim-run.json"), r#"{"status":"passed","base_seed":"ab","iterations":[]}"#).unwrap();',
  "}",
  ""
].join("\n");
const PASSING_MAIN = [
  "fn main() {",
  '    eprintln!("riptide sim iteration=0 seed=ab");',
  '    eprintln!("tx label=deposit ok=true");',
  "}",
  "",
].join("\n");

/** Mirrors the guided-sim runner's failure lines and exit code. */
const FAILING_MAIN = [
  "fn main() {",
  '    eprintln!("riptide sim iteration=0 seed=ab12");',
  '    eprintln!("riptide sim failure iteration=0 seed=ab12");',
  '    eprintln!("riptide sim: invariant solvency failed");',
  "    std::process::exit(1);",
  "}",
  "",
].join("\n");

/** A dependency-free crate standing in for a sim crate. */
async function writeCrate(dir: string, main: string): Promise<void> {
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(
    path.join(dir, "Cargo.toml"),
    '[package]\nname = "stand-in-sim"\nversion = "0.0.0"\nedition = "2021"\n\n[workspace]\n',
    "utf8"
  );
  await writeFile(path.join(dir, "src", "main.rs"), main, "utf8");
}

/** A minimal Workspace holding one guided-sim sweep run and its manifest. */
async function writeGuidedSimWorkspace(cwd: string, generatedFrom?: object): Promise<void> {
  const simDir = path.join(cwd, ".riptide", "sim");
  const runDir = path.join(simDir, "artifacts", "smoke");
  await mkdir(runDir, { recursive: true });
  if (generatedFrom) await writeFile(path.join(simDir, "generated-from.json"), JSON.stringify(generatedFrom));
  await writeFile(
    path.join(simDir, "Riptide.toml"),
    [
      "[sim.sweep]",
      'name = "rate_shock_bps"',
      "values = [0, 300]",
      "seeds_per_value = 2",
      "",
      "[sim.cartography]",
      'class = "lending.v1"',
      'risk_objective = "solvency"',
      "",
      "[sim.positive_control]",
      'parameter = "rate_shock_bps"',
      "value = 0",
      "",
      "[sim.lifecycle]",
      'required_flows = ["deposit", "liquidate"]',
      "",
    ].join("\n"),
    "utf8"
  );
  const iterations = [];
  for (const [index, shock] of [0, 0, 300, 300].entries()) {
    iterations.push({
      iteration: index,
      seed: index.toString(16).padStart(64, "0"),
      status: "passed",
      panic: false,
      parameters: { rate_shock_bps: shock },
      metrics: { bad_debt: shock * 10 + index },
      tx_outcomes: [
        { label: "deposit", ok: true },
        { label: "liquidate", ok: true },
      ],
      ...(shock === 300 && index === 3 ? { invariant_fires: ["solvency"] } : {}),
    });
  }
  await writeFile(
    path.join(runDir, "guided-sim-run.json"),
    JSON.stringify({
      schema_version: 1,
      status: "passed",
      base_seed: "52".repeat(32),
      retained_failing_seed: null,
      iterations,
    }),
    "utf8"
  );
  await proveRun(runDir, simDir);
}
