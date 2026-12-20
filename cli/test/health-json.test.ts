// `riptide readiness --json` health block — the command envelope carries
// the health report as `data.health`, and a failing check is the error
// shape (code, message, next) with the readiness report still attached.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runReadiness, type ReadinessCommandDeps } from "../src/commands/readiness.js";
import { buildHealthReport } from "../src/health/index.js";

const HEALTHY_VERSIONS: Record<string, string | undefined> = {
  node: "v24.11.1",
  npm: "11.6.2",
  rustc: "rustc 1.97.1 (abc123 2026-04-01)",
  cargo: "cargo 1.97.1 (def456 2026-04-01)",
  solana: "solana-cli 3.0.13 (channel: stable)",
  "cargo-build-sbf": "solana-cargo-build-sbf 3.0.13",
};

const SIMPLE_IDL = JSON.stringify({
  version: "0.1.0",
  name: "simple",
  instructions: [
    {
      name: "deposit",
      accounts: [{ name: "owner", signer: true }, { name: "pool", writable: true }],
      args: [{ name: "amount", type: "u64" }],
    },
  ],
  accounts: [{ name: "pool", fields: [{ name: "total_deposits", type: "u64" }] }],
});

const CLEAN_ADAPTER = `protocol = "generic"
program_so = "./simple.so"
idl_path = "../../idls/simple.json"

[accounts.pool]
kind = "shared"
space = 64

[instructions]
deposit = { action = "deposit", amount = "amount" }

[state_mapping]
"pool.total_deposits" = "pool.total_deposits"

[actions.deposit]
label = "Deposit"
takes = ["amount"]

[observations]
"pool.total_deposits" = "uint"

[personas.grinder]
label = "Grinder"
action_rate_multiplier = 1.0
action_weights = { deposit = 1.0 }
triggers = []

[lineage]
idl_source = "idls/simple.json"
generator = "hand-authored"
`;

interface EnvelopeShape {
  schema_version: string;
  command: string;
  ok: boolean;
  data?: {
    schemaVersion: string;
    health: {
      verdict: string;
      cwd: string;
      environment: { id: string; status: string }[];
      adapters: { name: string }[];
    };
  };
  error?: { code: string; message: string; next: string };
}

/** A user repo whose Workspace holds one clean adapter. */
async function workspaceWithCleanAdapter(): Promise<string> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "riptide-health-json-"));
  await mkdir(path.join(cwd, "idls"), { recursive: true });
  await writeFile(path.join(cwd, "idls", "simple.json"), SIMPLE_IDL, "utf8");
  const adapters = path.join(cwd, ".riptide", "adapters");
  await mkdir(adapters, { recursive: true });
  await writeFile(path.join(adapters, "simple.toml"), CLEAN_ADAPTER, "utf8");
  await writeFile(path.join(adapters, "simple.so"), Buffer.alloc(0));
  return cwd;
}

async function readinessJson(
  cwd: string,
  deps: Partial<ReadinessCommandDeps> = {},
  out?: string
): Promise<{ exitCode: number; stdout: string; stderr: string; envelope: EnvelopeShape }> {
  let stdout = "";
  let stderr = "";
  const exitCode = await runReadiness(
    ".",
    { json: true, ...(out ? { out } : {}) },
    {
      cwd,
      stdoutWrite: (chunk) => {
        stdout += chunk;
      },
      stderrWrite: (chunk) => {
        stderr += chunk;
      },
      ...deps,
    }
  );
  return { exitCode, stdout, stderr, envelope: JSON.parse(stdout) as EnvelopeShape };
}

function probing(versions: Record<string, string | undefined>): ReadinessCommandDeps["buildHealth"] {
  return (input) =>
    buildHealthReport({
      ...input,
      probeTool: async (spec: { id: string }) => {
        const version = versions[spec.id];
        return version ? { version } : {};
      },
    });
}

test("readiness --json health: a passing report is one success envelope on stdout", async () => {
  const cwd = await workspaceWithCleanAdapter();
  const { exitCode, stderr, envelope } = await readinessJson(cwd, {
    buildHealth: probing(HEALTHY_VERSIONS),
  });

  assert.equal(exitCode, 0);
  assert.equal(stderr, "");
  assert.equal(envelope.schema_version, "riptide-command.v1");
  assert.equal(envelope.command, "readiness");
  assert.equal(envelope.ok, true);
  assert.equal(envelope.error, undefined);
  assert.equal(envelope.data?.schemaVersion, "readiness.v2");
  assert.equal(envelope.data?.health.verdict, "pass");
  assert.ok(envelope.data?.health.environment.some((check) => check.id === "cargo-build-sbf"));
});

test("readiness --json health: a warning-only health check is a success envelope that exits 0", async () => {
  const cwd = await workspaceWithCleanAdapter();
  const { exitCode, stderr, envelope } = await readinessJson(cwd, {
    buildHealth: probing({ ...HEALTHY_VERSIONS, npm: "0.0.1" }),
  });

  assert.equal(exitCode, 0);
  assert.equal(stderr, "");
  assert.equal(envelope.ok, true);
  assert.equal(envelope.error, undefined);
  assert.equal(envelope.data?.health.verdict, "warn");
  assert.equal(envelope.data?.health.environment.find((check) => check.id === "npm")?.status, "warn");
});

test("readiness --json health: a missing prerequisite is the error shape with a next action", async () => {
  const cwd = await workspaceWithCleanAdapter();
  const { exitCode, stderr, envelope } = await readinessJson(cwd, {
    buildHealth: probing({ ...HEALTHY_VERSIONS, "cargo-build-sbf": undefined }),
  });

  assert.equal(exitCode, 2);
  assert.equal(stderr, "");
  assert.equal(envelope.command, "readiness");
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error?.code, "health_checks_failed");
  assert.match(envelope.error?.message ?? "", /cargo-build-sbf/);
  assert.match(envelope.error?.next ?? "", /cargo-build-sbf/);
  assert.equal(envelope.data?.schemaVersion, "readiness.v2");
  assert.equal(envelope.data?.health.verdict, "fail");
});

test("readiness --json health: a report that cannot be assembled is the error shape", async () => {
  const cwd = await workspaceWithCleanAdapter();
  const { exitCode, stderr, envelope } = await readinessJson(cwd, {
    buildHealth: async () => {
      throw new Error("adapter directory unreadable");
    },
  });

  assert.equal(exitCode, 2);
  assert.equal(stderr, "");
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error?.code, "health_report_failed");
  assert.match(envelope.error?.message ?? "", /adapter directory unreadable/);
  assert.ok((envelope.error?.next ?? "").length > 0);
  assert.equal(envelope.data, undefined);
});

test("readiness --json health: the files --out writes stay readiness-only", async () => {
  const cwd = await workspaceWithCleanAdapter();
  const { exitCode, envelope } = await readinessJson(
    cwd,
    { buildHealth: probing(HEALTHY_VERSIONS) },
    "out"
  );

  assert.equal(exitCode, 0);
  const file = JSON.parse(await readFile(path.join(cwd, "out", "readiness.json"), "utf8")) as Record<
    string,
    unknown
  >;
  assert.equal(file.schemaVersion, "readiness.v2");
  assert.equal(file.health, undefined);
  const { health: _health, ...readiness } = envelope.data!;
  assert.deepEqual(file, readiness);
});

test("readiness --json health: checks the inspected repo, not the caller's directory", async () => {
  const repo = await workspaceWithCleanAdapter();
  const caller = path.dirname(repo);
  let stdout = "";
  const exitCode = await runReadiness(path.basename(repo), { json: true }, {
    cwd: caller,
    stdoutWrite: (chunk) => {
      stdout += chunk;
    },
    stderrWrite: () => {},
    buildHealth: probing(HEALTHY_VERSIONS),
  });
  const envelope = JSON.parse(stdout) as EnvelopeShape;

  assert.equal(exitCode, 0);
  assert.equal(envelope.data?.health.cwd, repo);
  assert.deepEqual(
    envelope.data?.health.adapters.map((adapter) => adapter.name),
    ["simple"]
  );
});

test("readiness --json on an unbuilt program: error.next is the build, not an adapter edit", async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), "riptide-readiness-unbuilt-"));
  await writeFile(path.join(repo, "Anchor.toml"), "[programs.localnet]\nvault = \"11111111111111111111111111111111\"\n");
  await mkdir(path.join(repo, "programs", "vault", "src"), { recursive: true });
  await writeFile(path.join(repo, "programs", "vault", "src", "lib.rs"), "// program\n");
  // What `riptide init` writes before the IDL exists.
  await mkdir(path.join(repo, ".riptide", "adapters"), { recursive: true });
  await writeFile(
    path.join(repo, ".riptide", "adapters", "vault.toml"),
    'protocol = "generic"\nprogram_so = "target/deploy/vault.so"\nidl_path = "target/idl/vault.json"\n'
  );
  let stdout = "";
  const exitCode = await runReadiness(repo, { json: true }, {
    cwd: repo,
    stdoutWrite: (chunk) => {
      stdout += chunk;
    },
    stderrWrite: () => {},
    buildHealth: probing(HEALTHY_VERSIONS),
  });
  const envelope = JSON.parse(stdout) as { ok: boolean; error?: { next: string } };
  assert.equal(exitCode, 2);
  assert.match(envelope.error!.next, /`anchor build`/);
});
