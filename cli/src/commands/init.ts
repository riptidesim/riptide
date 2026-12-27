// `riptide init` — non-interactive scaffold of the `.riptide/` Workspace.
//
// Writes one adapter per detected program (IDL-derived where the IDL
// allows, otherwise a thin bootstrap) and the Workspace ignore file.
// It never prompts; the Skill calls it and owns everything it writes.

import chalk from "chalk";
import { Command } from "commander";
import path from "node:path";

import {
  ProgramDetectionError,
  RiptideDirExistsError,
  preflightScaffoldPrograms,
  scaffold,
  type ScaffoldResult,
  type ScaffoldedAdapter
} from "../init/index.js";
import type { AdapterReadiness } from "../init/readiness.js";
import { PROTOCOL_CHOICES, type Protocol } from "../init/personas-catalog.js";
import {
  errorEnvelope,
  oneLineMessage,
  renderEnvelope,
  resolveCommandIO,
  successEnvelope,
  type CommandError,
  type CommandIO
} from "../contract/index.js";

const SECONDARY_TEXT = "#A8A8A8";
const dim = (value: string) => chalk.hex(SECONDARY_TEXT)(value);

export interface InitOptions {
  force: boolean;
  dir: string;
  blank?: boolean;
  name?: string;
  /** Restrict a multi-program workspace to one program. */
  program?: string;
  protocol?: Protocol;
  profile?: Protocol;
  json?: boolean;
}

export type InitDeps = Omit<CommandIO, "cwd">;

export function createInitCommand(deps: InitDeps = {}): Command {
  const command = new Command("init").description("Scaffold the .riptide/ Workspace");

  command
    .option("--force", "Overwrite an existing .riptide/ directory", false)
    .option("--dir <path>", "Directory to scaffold under (defaults to cwd)", process.cwd())
    .option("--blank", "Allow scaffolding even when no Solana program is detected", false)
    .option("--name <program-name>", "Program name to use for a blank/manual scaffold")
    .option(
      "--program <program-name>",
      "Scaffold only this program (default: every program detected in the workspace)"
    )
    .option(
      "--protocol <protocol>",
      "Adapter protocol hint (amm, lending, perpetuals, liquid-staking, stablecoin, custom)"
    )
    .option("--profile <profile>", "Alias for --protocol")
    .option("--json", "Emit the result as a command envelope", false);

  return command.action(async (options: InitOptions) => {
    const exitCode = await runInit(options, deps);
    process.exitCode = exitCode;
  });
}

export async function runInit(options: InitOptions, deps: InitDeps = {}): Promise<number> {
  const cwd = path.resolve(options.dir);
  const { stdout, stderr } = resolveCommandIO(deps);

  try {
    const protocol = normalizeProfileOptions(options.protocol, options.profile) ?? "custom";
    preflightScaffoldPrograms({
      cwd,
      force: options.force,
      blank: Boolean(options.blank),
      program: options.program
    });
    const result = await scaffold({
      cwd,
      force: options.force,
      blank: Boolean(options.blank),
      programName: options.name,
      program: options.program,
      protocol
    });

    if (options.json) {
      stdout(renderEnvelope(successEnvelope("init", initResultJson(result))));
      return 0;
    }

    const programs = result.programNames.map((name) => chalk.cyan(name)).join(", ");
    stderr(
      chalk.bold(
        `riptide init: scaffolded .riptide/ for ${result.programNames.length} ${
          result.programNames.length === 1 ? "program" : "programs"
        } (${programs})\n`
      )
    );
    const summaryByPath = new Map(result.adapters.map((adapter) => [adapter.path, adapter]));
    for (const rel of result.created) {
      stderr(dim(`  created ${rel}\n`));
      const adapter = summaryByPath.get(rel);
      if (adapter?.kind === "defaults") {
        stderr(dim(`    ${describeDefaults(adapter)}\n`));
      }
      if (adapter) stderr(dim(`    ${describeReadiness(adapter.readiness)}\n`));
    }
    for (const warning of result.warnings) {
      stderr(chalk.yellow(`  warning: ${warning}\n`));
    }
    return 0;
  } catch (err) {
    if (options.json) {
      stdout(renderEnvelope(errorEnvelope("init", initFailure(err))));
      return err instanceof RiptideDirExistsError || err instanceof ProgramDetectionError ? 2 : 1;
    }
    if (err instanceof RiptideDirExistsError) {
      stderr(chalk.red(`riptide init: ${err.message}\n`));
      return 2;
    }
    if (err instanceof ProgramDetectionError) {
      stderr(chalk.red(`riptide init: ${err.message}\n`));
      return 2;
    }
    stderr(
      chalk.red(`riptide init: scaffold failed: ${errMessage(err)}\n`)
    );
    return 1;
  }
}

function normalizeProtocolOption(value: Protocol | undefined): Protocol | undefined {
  if (value === undefined) return undefined;
  const known = new Set<string>(PROTOCOL_CHOICES);
  if (known.has(value)) return value;
  throw new ProgramDetectionError(
    `invalid protocol ${JSON.stringify(value)}. Expected one of: ${[...known].join(", ")}.`,
    "init_invalid_option",
    `rerun with --protocol set to one of: ${[...known].join(", ")}`
  );
}

function normalizeProfileOptions(
  protocol: Protocol | undefined,
  profile: Protocol | undefined
): Protocol | undefined {
  const normalizedProtocol = normalizeProtocolOption(protocol);
  const normalizedProfile = normalizeProtocolOption(profile);
  if (
    normalizedProtocol !== undefined &&
    normalizedProfile !== undefined &&
    normalizedProtocol !== normalizedProfile
  ) {
    throw new ProgramDetectionError(
      `conflicting init profile options: --protocol ${JSON.stringify(normalizedProtocol)} and --profile ${JSON.stringify(normalizedProfile)}. Pick one.`,
      "init_invalid_option",
      "rerun with only --protocol"
    );
  }
  return normalizedProfile ?? normalizedProtocol;
}

export interface InitResultJson {
  programs: string[];
  created: string[];
  adapters: {
    program: string;
    path: string;
    kind: ScaffoldedAdapter["kind"];
    mapped_instructions: string[];
    declared_accounts: string[];
    gaps: number;
    mappings: {
      instruction: string;
      evidence: string;
      amount: string | null;
      /** Args sent as a fixed value. */
      args: Record<string, number>;
      source_read: boolean;
      accounts: { slot: string; how: string; evidence: string; basis: string }[];
    }[];
    unmapped_instructions: { instruction: string; accounts_resolved: boolean; reason: string; next: string }[];
    readiness: { status: string; findings: string[]; setup_gaps: number; next: string };
  }[];
  warnings: string[];
}

function initResultJson(result: ScaffoldResult): InitResultJson {
  return {
    programs: result.programNames,
    created: result.created,
    adapters: result.adapters.map((adapter) => ({
      program: adapter.programName,
      path: adapter.path,
      kind: adapter.kind,
      mapped_instructions: adapter.mappedInstructions,
      declared_accounts: adapter.declaredAccounts,
      gaps: adapter.gaps,
      mappings: adapter.mapped.map((entry) => ({
        instruction: entry.name,
        evidence: entry.evidence,
        amount: entry.amount ?? null,
        args: Object.fromEntries(entry.floors.map((name) => [name, 0])),
        source_read: entry.sourceRead,
        accounts: entry.accounts.map(({ slot, how, entry: account, evidence, basis, at }) => ({ slot, how, ...(account ? { entry: account } : {}), evidence, basis, ...(at ? { at } : {}) }))
      })),
      unmapped_instructions: adapter.unmapped.map((entry) => ({
        instruction: entry.instruction,
        accounts_resolved: entry.accountsResolved,
        reason: entry.reason,
        next: entry.next
      })),
      readiness: {
        status: adapter.readiness.status,
        findings: adapter.readiness.findings,
        setup_gaps: adapter.readiness.setupGaps,
        next: adapter.readiness.next
      }
    })),
    warnings: result.warnings
  };
}

function initFailure(err: unknown): CommandError {
  if (err instanceof RiptideDirExistsError || err instanceof ProgramDetectionError) {
    return { code: err.code, message: oneLineMessage(err.message), next: err.next };
  }
  return {
    code: "init_scaffold_failed",
    message: `scaffold failed: ${oneLineMessage(errMessage(err))}`,
    next: "check that the repo directory is writable and its IDL files parse, then rerun `riptide init --json`"
  };
}

function describeDefaults(adapter: ScaffoldedAdapter): string {
  const parts = [
    `${count(adapter.declaredAccounts.length, "account")} and ${count(
      adapter.mappedInstructions.length,
      "instruction"
    )} derived from the IDL`
  ];
  if (adapter.gaps > 0) {
    parts.push(`${count(adapter.gaps, "gap")} recorded under [lineage]`);
  }
  return parts.join(", ");
}

function describeReadiness(readiness: AdapterReadiness): string {
  switch (readiness.status) {
    case "rejected":
      return `readiness rejects it: ${readiness.findings[0]?.split("\n")[0]}`;
    case "needs_setup":
      return `readiness accepts it; ${count(readiness.setupGaps, "tick-0 setup gap")} before it can run`;
    case "ready":
      return "readiness accepts it; tick 0 is derived";
  }
}

function count(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
