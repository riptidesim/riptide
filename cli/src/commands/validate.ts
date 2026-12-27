// `riptide validate <assessment-dir>` — the structural gate the Skill runs
// before it delivers anything. It recognises the output the directory holds:
// an Assessment (intact Engine Output, a schema-valid Assessment Context and
// every required assessment.md section), an Out-of-Scope Note or a Blocker
// Report (schema-valid, required sections, no risk surface).

import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { Command } from "commander";

import { ASSESSMENT_CONTEXT_FILE, ENGINE_OUTPUT_FILE, type AssessmentContext } from "../assess/context.js";
import type { AssessmentModel } from "../assess/model.js";
import { generateAssessmentNarrative } from "../assess/narrative.js";
import { BLOCKER_REPORT_FILE, validateOutput, type BlockerReport, type OutputKind } from "../assess/outputs.js";
import { renderBlockerReportHtml } from "../assess/render-blocker-html.js";
import { renderAssessmentHtml } from "../assess/render-html.js";
import { renderAssessmentMarkdown } from "../assess/render-markdown.js";
import {
  errorEnvelope,
  oneLineMessage,
  renderEnvelope,
  resolveCommandIO,
  successEnvelope,
  type CommandError,
  type CommandIO
} from "../contract/index.js";
import { WriteFailure, writeWhole } from "../whole-files.js";

export interface ValidateOptions {
  html?: boolean;
  json?: boolean;
}

export function createValidateCommand(deps: CommandIO = {}): Command {
  return new Command("validate")
    .description(
      "Check the Assessment, Out-of-Scope Note or Blocker Report in a directory before the Skill delivers it"
    )
    .argument(
      "<assessment-dir>",
      "Directory holding an Assessment, an Out-of-Scope Note or a Blocker Report"
    )
    .option("--html", "Once the gate passes, also write the Assessment or Blocker Report as one self-contained HTML page in the directory", false)
    .option("--json", "Emit the result as a command envelope", false)
    .action(async (dir: string, options: ValidateOptions) => {
      const exitCode = await runValidate(dir, options, deps);
      process.exitCode = exitCode;
    });
}

export async function runValidate(
  dir: string,
  options: ValidateOptions,
  deps: CommandIO = {}
): Promise<number> {
  const { stdout, stderr, cwd } = resolveCommandIO(deps);
  const label = path.relative(cwd, path.resolve(cwd, dir)) || ".";

  let problems: CommandError[];
  let kind: string | null = null;
  try {
    if (!(await isDirectory(path.resolve(cwd, dir)))) {
      problems = [
        {
          code: "validate_dir_not_found",
          message: `assessment directory ${label} not found`,
          next: "pass the directory `riptide assess --out` rendered the Engine Output into"
        }
      ];
    } else {
      const validation = await validateOutput(path.resolve(cwd, dir), label);
      if (validation.ok) {
        const html = options.html ? await writeHtml(path.resolve(cwd, dir), validation.result.kind) : undefined;
        const page = html ? path.join(label, html) : null;
        if (options.json) {
          stdout(
            renderEnvelope(
              successEnvelope("validate", {
                schema_version: "validate-cli.v1",
                ...validation.result,
                ...(options.html ? { html: page } : {})
              })
            )
          );
        } else {
          stdout(`riptide validate: PASS ${label} (${validation.result.kind})\n${page ? `  html: ${page}\n` : ""}`);
        }
        return 0;
      }
      problems = validation.problems;
      kind = validation.kind;
    }
  } catch (error) {
    const unwritten = error instanceof WriteFailure ? error : null;
    const failure: CommandError = {
      code: unwritten ? "validate_write_failed" : "validate_failed",
      message: (unwritten ? `${label} passed, but its page was not written: ` : "") + oneLineMessage(error instanceof Error ? error.message : String(error)),
      next: unwritten ? `${unwritten.next}, then rerun \`riptide validate ${label} --html --json\`` : `check that ${label} and its files are readable, then rerun \`riptide validate ${label} --json\``
    };
    if (options.json) stdout(renderEnvelope(errorEnvelope("validate", failure)));
    else stderr(`riptide validate: ${failure.message}\n  next: ${failure.next}\n`);
    return 2;
  }

  if (options.json) {
    stdout(renderEnvelope(errorEnvelope("validate", problems[0]!, { assessment_dir: label, kind, problems })));
  } else {
    stderr(
      `riptide validate: FAIL ${label}\n` +
        problems.map((problem) => `  ✗ ${problem.code}: ${problem.message}\n    next: ${problem.next}\n`).join("")
    );
  }
  return 1;
}

/** Write the page for an output the gate just passed; null for an Out-of-Scope Note, which has none. */
async function writeHtml(dir: string, kind: OutputKind): Promise<string | null> {
  const read = async <T>(file: string) => JSON.parse(await readFile(path.join(dir, file), "utf8")) as T;
  if (kind === "out-of-scope-note") return null;
  if (kind === "blocker-report") {
    writeWhole(path.join(dir, "blocker-report.html"), renderBlockerReportHtml(await read<BlockerReport>(BLOCKER_REPORT_FILE)));
    return "blocker-report.html";
  }
  const model = await read<AssessmentModel>(ENGINE_OUTPUT_FILE);
  const context = await read<AssessmentContext>(ASSESSMENT_CONTEXT_FILE);
  const markdown = renderAssessmentMarkdown(model, generateAssessmentNarrative(model));
  writeWhole(path.join(dir, "assessment.html"), renderAssessmentHtml(markdown, model, { context }));
  return "assessment.html";
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}
