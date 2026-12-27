// `riptide assess <campaign-root>` — ingest existing guided-sim cartography
// artifacts and generate a protocol assessment (canonical-hashed assessment.json +
// byte-deterministic assessment.md). Ingest-only: it never runs the engine. Run
// `riptide sim run` then `riptide sim surface` first, then assess the root it writes.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { Command } from "commander";

import {
  ASSESSMENT_VERDICTS,
  AssessmentIngestError,
  COVERAGE_STATUSES,
  GUIDED_SIM_ADAPTER,
  assessmentShape,
  ingestAssessmentWorkspace,
  requireCartographyModel,
  serializeAssessment,
  withExecutionHonesty,
  workspaceRelative,
  type AssessmentInputs,
  type AssessmentModel,
  type AssessmentVerdict,
  type CartographyAssessmentModel
} from "../assess/model.js";
import {
  failedGates,
  reverifyAtEmit,
  type ExecutionHonestyReport
} from "../sim/honesty-gates.js";
import type { AssessmentNarrative } from "../assess/model.js";
import { ASSESSMENT_CONTEXT_FILE } from "../assess/context.js";
import { generateAssessmentNarrative } from "../assess/narrative.js";
import { renderAssessmentBrief } from "../assess/render-brief.js";
import { renderAssessmentHtml } from "../assess/render-html.js";
import { renderAssessmentMarkdown } from "../assess/render-markdown.js";
import {
  pickColorizer,
  relativizePath,
  shouldUseColor,
  type Colorizer
} from "../display/index.js";
import {
  errorEnvelope,
  oneLineMessage,
  renderEnvelope,
  resolveCommandIO,
  successEnvelope,
  type CommandError,
  type CommandIO
} from "../contract/index.js";
import { renderCliError } from "../errors/render.js";
import { onInterrupt, type Interrupt } from "../interrupt.js";
import { isRunning, makeFolder, WriteFailure, writeAllWhole, writeWhole } from "../whole-files.js";

const execFileAsync = promisify(execFile);

const ASSESSMENT_JSON_FILE = "assessment.json";
const ASSESSMENT_MD_FILE = "assessment.md";
const ASSESSMENT_HTML_FILE = "assessment.html";
const ASSESSMENT_PDF_FILE = "assessment.pdf";
const BRIEF_HTML_FILE = "brief.html";
const BRIEF_PDF_FILE = "brief.pdf";

/** Chromium/Chrome binaries probed for the PDF binder, in order. */
const CHROMIUM_BINARIES = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "chrome"
];

export interface AssessOptions {
  out?: string;
  input?: string;
  protocolName?: string;
  repository?: string;
  commit?: string;
  riptideVersion?: string;
  assessmentDate?: string;
  verdict?: string;
  html?: boolean;
  pdf?: boolean;
  brief?: boolean;
  json?: boolean;
}

export interface AssessCommandDeps extends CommandIO {
  color?: boolean;
}

/** Thrown for CLI-input problems (bad flag, malformed input file). Message-first. */
export type AssessmentInputErrorCode =
  | "assess_input_not_found"
  | "assess_input_unreadable"
  | "assess_input_invalid"
  | "assess_out_holds_assessment"
  | "assess_out_not_latest";

export class AssessmentInputError extends Error {
  readonly hint: string | undefined;
  readonly code: AssessmentInputErrorCode;
  constructor(message: string, hint?: string, code: AssessmentInputErrorCode = "assess_input_invalid") {
    super(hint ? `${message}\n  next: ${hint}` : message);
    this.name = "AssessmentInputError";
    this.hint = hint;
    this.code = code;
  }
}

export function createAssessCommand(deps: AssessCommandDeps = {}): Command {
  return new Command("assess")
    .description(
      "Generate a protocol assessment (assessment.json + assessment.md) from an existing campaign root. " +
        "Ingest-only: it reports simulation evidence over the campaign's declared region, not audit signoff or protocol safety."
    )
    .argument("<campaign-root>", "Path to a guided-sim root written by `riptide sim surface`")
    .option("--out <dir>", "Directory to write assessment artifacts (default: the campaign root)")
    .option("--input <file>", "JSON file of Risk Plan / coverage / verdict inputs to fold over campaign defaults")
    .option("--protocol-name <name>", "Protocol display name (default: the campaign name)")
    .option("--repository <url>", "Protocol repository, recorded in the executive summary")
    .option("--commit <sha>", "Assessed commit SHA, recorded in the executive summary")
    .option("--riptide-version <version>", "Riptide version or commit, recorded in the toolchain section")
    .option("--assessment-date <iso-date>", "Assessment date (ISO); omitted by default so output stays deterministic")
    .option(
      `--verdict <verdict>`,
      `Declared send/readiness verdict (one of: ${ASSESSMENT_VERDICTS.join(", ")}); derived from the campaign when omitted`
    )
    .option("--html", "Also write assessment.html from the Engine Output (out of the byte-hash gate); `riptide validate --html` rewrites it with the Assessment Context", false)
    .option("--pdf", "Also write assessment.pdf rendered from the HTML via a local headless browser (implies --html)", false)
    .option(
      "--brief",
      "Also write a one-page brief.html + brief.pdf executive brief rendered from the assessment model (out of the byte-hash gate)",
      false
    )
    .option("--json", "Emit the result as a command envelope instead of the cold-read summary", false)
    .action(async (campaignRoot: string, options: AssessOptions) => {
      const exitCode = await runAssess(campaignRoot, options, deps);
      process.exitCode = exitCode;
    });
}

export async function runAssess(
  campaignRoot: string,
  options: AssessOptions,
  deps: AssessCommandDeps = {}
): Promise<number> {
  const { stdout, stderr, cwd } = resolveCommandIO(deps);
  let executionHonesty: ExecutionHonestyReport | null = null;

  try {
    const root = path.resolve(cwd, campaignRoot);
    const outDir = options.out ? path.resolve(cwd, options.out) : root;
    await assertNoAssessmentAt(outDir, cwd);
    if (options.out) await assertOutSortsLast(outDir, cwd);
    const inputs = await resolveInputs(cwd, options);

    // The reviewer-facing root label is repo/workspace-relative (R1): it is the
    // prefix every rendered artifact path inherits, so relativizing it here keeps
    // the whole assessment free of absolute machine paths and byte-stable across
    // checkouts. The on-disk artifacts still write to the absolute `root`.
    const campaignRootLabel = workspaceRelative(root, cwd);

    const model = await ingestAssessmentWorkspace({ campaignRoot: root, campaignRootLabel, inputs });

    // Execution-honesty gate (guided-sim only): re-verify the gate report the
    // producer recorded in campaign-summary.json and BLOCK emit on a failed
    // gate. Gated on the guided-sim adapter so real-campaign assessments — and
    // the frozen cartography bytes — are never affected. Runs before any
    // artifact is written so a blocked report is never emitted.
    executionHonesty = resolveExecutionHonesty(model);
    if (executionHonesty && executionHonesty.status === "blocked") {
      throw new AssessmentIngestError(
        "execution-honesty gates blocked this guided-sim assessment:\n" +
          failedGates(executionHonesty)
            .map((gate) => `    ✗ ${gate.id}: ${gate.detail}`)
            .join("\n"),
        "Fix the guided sim (declare/pass a positive control, run the full lifecycle, keep the surface deterministic), re-run `riptide sim run` + `riptide sim surface`, then assess again.",
        "assess_honesty_gates_blocked"
      );
    }

    const emittedModel = withExecutionHonesty(model, executionHonesty);
    const narrative = generateAssessmentNarrative(emittedModel);
    const markdown = renderAssessmentMarkdown(emittedModel, narrative);
    const json = serializeAssessment(emittedModel);

    const jsonPath = path.join(outDir, ASSESSMENT_JSON_FILE);
    const mdPath = path.join(outDir, ASSESSMENT_MD_FILE);
    if (executionHonesty) {
      await assertAssessmentArtifactsStableAtEmit({ jsonPath, mdPath, json, markdown });
    }
    // assessment.json is the canonical, self-digested model; assessment.md is the
    // byte-deterministic render the digest transitively covers. The markdown
    // already ends in a single trailing newline; the JSON is written verbatim.
    makeFolder(outDir);
    writeAllWhole([
      [jsonPath, json],
      [mdPath, markdown]
    ]);

    // Presentation exports: a styled HTML rendering of the hashed markdown
    // (optionally bound to PDF), plus the one-page executive brief. Explicitly
    // out of the byte-hash gate, though brief.html itself renders
    // byte-deterministically from the model.
    const exports = await writePresentationExports(emittedModel, narrative, markdown, outDir, options);

    if (options.json) {
      stdout(
        renderEnvelope(
          successEnvelope("assess", {
            schema_version: "assess-cli.v1",
            assessment_digest: emittedModel.assessment_digest,
            verdict: { value: emittedModel.verdict.value, source: emittedModel.verdict.source },
            artifacts: {
              assessment_json: jsonPath,
              assessment_md: mdPath,
              ...(exports.htmlPath ? { assessment_html: exports.htmlPath } : {}),
              ...(exports.pdfPath ? { assessment_pdf: exports.pdfPath } : {}),
              ...(exports.briefHtmlPath ? { brief_html: exports.briefHtmlPath } : {}),
              ...(exports.briefPdfPath ? { brief_pdf: exports.briefPdfPath } : {})
            },
            ...(exports.pdfSkipped ? { pdf_skipped: exports.pdfSkipped } : {}),
            ...(exports.briefPdfSkipped ? { brief_pdf_skipped: exports.briefPdfSkipped } : {}),
            shape: assessmentShape(emittedModel),
            ...(emittedModel.campaign
              ? {
                  campaign: {
                    campaign_id: emittedModel.campaign.campaign_id,
                    campaign_digest: emittedModel.campaign.campaign_digest,
                    surface_sha256: emittedModel.reproduction.hashes.surface_sha256
                  }
                }
              : {}),
            ...(executionHonesty ? { execution_honesty: executionHonesty } : {})
          })
        )
      );
    } else {
      const summaryArtifacts: SummaryArtifacts = { jsonPath, mdPath, campaignRootPath: root, ...exports };
      stdout(
        assessmentShape(emittedModel) === "correctness"
          ? renderCorrectnessSummary(emittedModel, summaryArtifacts, cwd, deps)
          : renderAssessSummary(
              requireCartographyModel(emittedModel),
              summaryArtifacts,
              cwd,
              deps,
              executionHonesty
            )
      );
    }
    return 0;
  } catch (error) {
    const exitCode = error instanceof AssessmentIngestError || error instanceof AssessmentInputError ? 1 : 2;
    if (options.json) {
      stdout(
        renderEnvelope(
          errorEnvelope(
            "assess",
            assessFailure(error),
            executionHonesty ? { execution_honesty: executionHonesty } : undefined
          )
        )
      );
      return exitCode;
    }
    stderr(
      renderCliError(withHint(error), {
        env: process.env,
        color: deps.color,
        isTTY: Boolean(process.stderr.isTTY)
      })
    );
    return exitCode;
  }
}

/**
 * Resolve the execution-honesty gate report for a guided-sim assessment. Reads
 * the report the producer recorded in `campaign-summary.json` and re-verifies
 * the determinism gate against the freshly hashed on-disk `risk-surface.json`
 * (`model.reproduction.hashes.surface_sha256`). Returns `null` for non-guided-sim
 * assessments (the gates do not apply). A guided-sim surface with no recorded
 * report is itself blocked: the gates are mandatory for guided-sim emit.
 */
function resolveExecutionHonesty(model: AssessmentModel): ExecutionHonestyReport | null {
  if (model.campaign?.adapter !== GUIDED_SIM_ADAPTER) return null;

  // The report the model was built from, not a second read of the summary.
  const recorded = model.execution_honesty ?? null;
  if (!recorded) {
    return {
      schema_version: "execution-honesty.v1",
      status: "blocked",
      gates: [
        {
          id: "positive_control",
          status: "fail",
          detail:
            "no execution-honesty gate report recorded in campaign-summary.json; re-run `riptide sim surface` with the current CLI."
        }
      ],
      surface_sha256: model.reproduction.hashes.surface_sha256 ?? ""
    };
  }
  const actualSurfaceSha256 = model.reproduction.hashes.surface_sha256 ?? "";
  return reverifyAtEmit(recorded, actualSurfaceSha256);
}

/** An Assessment, once its Assessment Context is written, is never overwritten: each rerun renders into its own directory. */
async function assertNoAssessmentAt(outDir: string, cwd: string): Promise<void> {
  if (!existsSync(path.join(outDir, ASSESSMENT_CONTEXT_FILE))) return;
  const label = path.relative(cwd, outDir) || ".";
  throw new AssessmentInputError(
    `${label} already holds an Assessment (${ASSESSMENT_CONTEXT_FILE}); an Assessment is never overwritten`,
    `render into a new Assessment directory beside ${label} with \`riptide assess --out\`, then compare the two with \`riptide delta ${label} <new-dir> --json\``,
    "assess_out_holds_assessment"
  );
}

/**
 * Assessments beside each other are ordered by name, and the Delta pairs a
 * rerun with the latest earlier one; a new Assessment must sort after every
 * Assessment already written beside it.
 */
async function assertOutSortsLast(outDir: string, cwd: string): Promise<void> {
  const parent = path.dirname(outDir);
  const name = path.basename(outDir);
  if (!existsSync(parent)) return;
  const later = (await readdir(parent, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name > name)
    .filter((entry) => existsSync(path.join(parent, entry.name, ASSESSMENT_CONTEXT_FILE)))
    .map((entry) => entry.name)
    .sort();
  if (later.length === 0) return;
  const label = path.relative(cwd, outDir) || ".";
  const latest = later[later.length - 1]!;
  throw new AssessmentInputError(
    `${label} sorts before Assessment ${latest} beside it; a Delta pairs each Assessment with the latest one named before it`,
    `render into a directory beside ${label} whose name sorts after ${latest}, such as the next zero-padded number`,
    "assess_out_not_latest"
  );
}

async function assertAssessmentArtifactsStableAtEmit(input: {
  jsonPath: string;
  mdPath: string;
  json: string;
  markdown: string;
}): Promise<void> {
  const drifts = (
    await Promise.all([
      artifactDrift(input.jsonPath, ASSESSMENT_JSON_FILE, input.json),
      artifactDrift(input.mdPath, ASSESSMENT_MD_FILE, input.markdown)
    ])
  ).filter((detail): detail is string => detail !== null);

  if (drifts.length === 0) return;
  const cut = await cutShort(input.jsonPath);
  if (cut) {
    throw new AssessmentIngestError(
      `${input.jsonPath} is not a whole file: an earlier render was stopped while it wrote it.`,
      `delete ${input.jsonPath} and the ${ASSESSMENT_MD_FILE} beside it, then rerun \`riptide assess --json\``,
      "assess_artifacts_drifted"
    );
  }
  throw new AssessmentIngestError(
    "execution-honesty gates blocked this guided-sim assessment:\n" +
      drifts.map((detail) => `    ✗ determinism: ${detail}`).join("\n"),
    "The existing assessment artifact(s) do not match the freshly rendered bytes. Re-run `riptide assess` into a clean output directory, or perform a documented additive re-pin.",
    "assess_artifacts_drifted"
  );
}

async function cutShort(jsonPath: string): Promise<boolean> {
  const text = await readFile(jsonPath, "utf8").catch(() => null);
  if (text === null) return false;
  try {
    JSON.parse(text);
    return false;
  } catch {
    return true;
  }
}

async function artifactDrift(
  filePath: string,
  label: string,
  expectedBytes: string
): Promise<string | null> {
  let existing: string;
  try {
    existing = await readFile(filePath, "utf8");
  } catch {
    return null;
  }
  if (existing === expectedBytes) return null;
  return `${label} drift: existing sha256 ${sha256(existing).slice(0, 16)}… does not match freshly rendered sha256 ${sha256(expectedBytes).slice(0, 16)}….`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// ---------------------------------------------------------------------------
// Input resolution: flags + optional JSON input file, flags win
// ---------------------------------------------------------------------------

async function resolveInputs(cwd: string, options: AssessOptions): Promise<AssessmentInputs> {
  const fromFile = options.input ? await readInputFile(cwd, options.input) : {};

  const protocolOverrides = {
    ...(fromFile.protocol ?? {}),
    ...definedProtocol(options)
  };
  const protocol = Object.keys(protocolOverrides).length > 0 ? protocolOverrides : undefined;

  const verdict = options.verdict ? parseVerdict(options.verdict) : fromFile.verdict;
  if (verdict !== undefined) validateVerdict(verdict);
  if (fromFile.coverage) validateCoverage(fromFile.coverage);

  return {
    ...fromFile,
    ...(protocol ? { protocol } : {}),
    ...(verdict !== undefined ? { verdict } : {})
  };
}

function definedProtocol(options: AssessOptions): AssessmentInputs["protocol"] {
  const protocol: Record<string, string> = {};
  if (options.protocolName) protocol.name = options.protocolName;
  if (options.repository) protocol.repository = options.repository;
  if (options.commit) protocol.commit = options.commit;
  if (options.riptideVersion) protocol.riptide_version = options.riptideVersion;
  if (options.assessmentDate) protocol.assessment_date = options.assessmentDate;
  return protocol as AssessmentInputs["protocol"];
}

async function readInputFile(cwd: string, file: string): Promise<AssessmentInputs> {
  const inputPath = path.resolve(cwd, file);
  let raw: string;
  try {
    raw = await readFile(inputPath, "utf8");
  } catch (err) {
    if (isNotFound(err)) {
      throw new AssessmentInputError(
        `assessment input file not found at ${inputPath}.`,
        "Point --input at a JSON file of Risk Plan / coverage / verdict inputs, or omit it to use campaign-derived defaults.",
        "assess_input_not_found"
      );
    }
    throw new AssessmentInputError(
      `could not read assessment input file at ${inputPath}: ${errMessage(err)}.`,
      undefined,
      "assess_input_unreadable"
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new AssessmentInputError(
      `assessment input file is not valid JSON: ${errMessage(err)}.`,
      "The --input file must be a JSON object of assessment inputs (protocol, riskPlan, coverage, verdict, ...)."
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AssessmentInputError(
      "assessment input file must be a JSON object.",
      "Wrap the inputs in an object, e.g. {\"verdict\": \"ready_to_send\", \"riskPlan\": { ... }}."
    );
  }
  return parsed as AssessmentInputs;
}

function parseVerdict(value: string): AssessmentVerdict {
  validateVerdict(value);
  return value as AssessmentVerdict;
}

function validateVerdict(value: string): void {
  if (!(ASSESSMENT_VERDICTS as readonly string[]).includes(value)) {
    throw new AssessmentInputError(
      `unknown verdict ${JSON.stringify(value)}.`,
      `Use one of: ${ASSESSMENT_VERDICTS.join(", ")}.`
    );
  }
}

function validateCoverage(coverage: AssessmentInputs["coverage"]): void {
  if (!Array.isArray(coverage)) {
    throw new AssessmentInputError(
      "assessment input `coverage` must be an array of coverage rows.",
      "Each row needs priority, flow, status, evidence_tier, commands, artifacts, and notes."
    );
  }
  for (const row of coverage) {
    if (!row || typeof row !== "object" || !(COVERAGE_STATUSES as readonly string[]).includes(row.status)) {
      throw new AssessmentInputError(
        `coverage row has an unknown status ${JSON.stringify((row as { status?: unknown })?.status)}.`,
        `Use one of: ${COVERAGE_STATUSES.join(", ")}.`
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Presentation exports (R5) — styled HTML + optional PDF, out of the byte gate
// ---------------------------------------------------------------------------

interface PresentationExports {
  htmlPath?: string;
  pdfPath?: string;
  /** When the PDF binder was requested but no headless browser was found. */
  pdfSkipped?: string;
  briefHtmlPath?: string;
  briefPdfPath?: string;
  /** When the brief PDF was requested but no headless browser was found. */
  briefPdfSkipped?: string;
}

async function writePresentationExports(
  model: AssessmentModel,
  narrative: AssessmentNarrative,
  markdown: string,
  outDir: string,
  options: AssessOptions
): Promise<PresentationExports> {
  const wantHtml = Boolean(options.html) || Boolean(options.pdf);
  const wantBrief = Boolean(options.brief);
  if (!wantHtml && !wantBrief) return {};

  const out: PresentationExports = {};
  const wantPdf = Boolean(options.pdf) || wantBrief;
  // Probe for the PDF binder once; the assessment PDF and the brief PDF share it.
  const browser = wantPdf ? await findChromium() : null;
  const noBrowser =
    "no local headless browser found (set RIPTIDE_CHROMIUM to a Chromium/Chrome binary).";

  if (wantHtml) {
    const htmlPath = path.join(outDir, ASSESSMENT_HTML_FILE);
    writeWhole(htmlPath, renderAssessmentHtml(markdown, model));
    out.htmlPath = htmlPath;
    if (options.pdf) {
      if (browser) {
        const pdfPath = path.join(outDir, ASSESSMENT_PDF_FILE);
        // The PDF opens with a cover the page does not have, so it prints from its own source.
        await printPdf(browser, renderAssessmentHtml(markdown, model, { cover: true }), pdfPath);
        out.pdfPath = pdfPath;
      } else {
        out.pdfSkipped = `${noBrowser} assessment.html still rendered.`;
      }
    }
  }

  if (wantBrief) {
    const briefHtmlPath = path.join(outDir, BRIEF_HTML_FILE);
    const brief = renderAssessmentBrief(model, narrative);
    writeWhole(briefHtmlPath, brief);
    out.briefHtmlPath = briefHtmlPath;
    if (browser) {
      const briefPdfPath = path.join(outDir, BRIEF_PDF_FILE);
      await printPdf(browser, brief, briefPdfPath);
      out.briefPdfPath = briefPdfPath;
    } else {
      out.briefPdfSkipped = `${noBrowser} brief.html still rendered.`;
    }
  }

  return out;
}

/** Locate a Chromium/Chrome binary, honoring RIPTIDE_CHROMIUM first. */
async function findChromium(): Promise<string | null> {
  const override = process.env.RIPTIDE_CHROMIUM;
  if (override && override.trim().length > 0) return override;
  for (const candidate of CHROMIUM_BINARIES) {
    try {
      // Probe the binary directly; a missing binary throws ENOENT. No shell, so
      // no arg-escaping deprecation and no PATH-injection surface.
      await execFileAsync(candidate, ["--version"], { timeout: 10_000 });
      return candidate;
    } catch (err) {
      if (isNotFound(err)) continue;
      // The binary exists but `--version` exited non-zero or timed out; still
      // usable for printing, so accept it rather than falling through.
      return candidate;
    }
  }
  return null;
}

/**
 * Print a page to PDF via a headless browser's `--print-to-pdf`. The PDF is a
 * presentation export of the hashed markdown and is NOT byte-gated (PDF
 * engines embed timestamps/object ids that are not byte-stable). The browser
 * works in a folder of its own, so one that is stopped, hangs or crashes
 * leaves no half PDF, and the folder goes with it.
 */
async function printPdf(browser: string, page: string, pdfPath: string): Promise<void> {
  const name = path.basename(pdfPath);
  const interrupt: Interrupt = { signal: null, children: new Set() };
  let work: string | null = null;
  const removeWork = () => {
    // The browser's own helper processes may still be closing their files.
    if (work) rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  const stopListening = onInterrupt(interrupt, (signal) => {
    removeWork();
    process.stderr.write(`riptide assess: stopped by ${signal} while printing ${name}; the Assessment itself is written\n  next: rerun the command for the PDF, or leave out --pdf and --brief\n`);
  });
  try {
    work = pdfFolder(path.dirname(pdfPath));
    const source = path.join(work, "page.html");
    const printed = path.join(work, "page.pdf");
    writeWhole(source, page);
    const run = execFileAsync(
      browser,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-pdf-header-footer",
        `--user-data-dir=${path.join(work, "profile")}`,
        `--print-to-pdf=${printed}`,
        pathToFileURL(source).href
      ],
      { timeout: PDF_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }
    );
    interrupt.children.add(run.child);
    let pdf: Buffer;
    try {
      await run;
      pdf = await readFile(printed);
    } catch (error) {
      throw new PdfFailure(`the Assessment is written, but ${name} is not: ${whyNoPdf(browser, error)}`);
    }
    writeWhole(pdfPath, pdf);
  } finally {
    stopListening();
    removeWork();
  }
}

const PDF_TIMEOUT_MS = 60_000;

class PdfFailure extends Error {
  readonly next = "set RIPTIDE_CHROMIUM to a Chromium or Chrome that starts, or leave out --pdf and --brief";
}

/** A folder beside the PDF, where every browser may read, named after this process so a later one can remove it if this one is killed. */
function pdfFolder(outDir: string): string {
  const start = ".riptide-pdf-";
  for (const name of readdirSync(outDir)) {
    const owner = name.startsWith(start) ? Number(name.slice(start.length).split("-")[0]) : NaN;
    if (owner > 0 && !isRunning(owner)) rmSync(path.join(outDir, name), { recursive: true, force: true });
  }
  try {
    return mkdtempSync(path.join(outDir, `${start}${process.pid}-`));
  } catch (error) {
    throw new WriteFailure(path.join(outDir, "assessment.pdf"), error);
  }
}

function whyNoPdf(browser: string, error: unknown): string {
  const { code, killed, signal } = error as { code?: string | number | null; killed?: boolean; signal?: string | null };
  if (killed) return `the browser ${browser} did not finish in ${PDF_TIMEOUT_MS / 1000} s`;
  if (signal) return `the browser ${browser} was killed by ${signal}`;
  if (typeof code === "number") return `the browser ${browser} exited with code ${code}`;
  if ((error as NodeJS.ErrnoException).syscall?.startsWith("spawn")) return `the browser ${browser} could not be started (${code})`;
  return `the browser ${browser} exited without printing one`;
}

// ---------------------------------------------------------------------------
// Cold-read summary (jest-style with the rest of the CLI)
// ---------------------------------------------------------------------------

interface SummaryArtifacts {
  jsonPath: string;
  mdPath: string;
  campaignRootPath: string;
  htmlPath?: string;
  pdfPath?: string;
  pdfSkipped?: string;
  briefHtmlPath?: string;
  briefPdfPath?: string;
  briefPdfSkipped?: string;
}

/** Cold-read artifact lines shared by both summary shapes. */
function presentationArtifactLines(artifacts: SummaryArtifacts, cwd: string, c: Colorizer): string[] {
  return [
    ...(artifacts.htmlPath ? [`  HTML: ${c.cyan(relativizePath(artifacts.htmlPath, cwd))}`] : []),
    ...(artifacts.pdfPath ? [`  PDF: ${c.cyan(relativizePath(artifacts.pdfPath, cwd))}`] : []),
    ...(artifacts.pdfSkipped ? [`  PDF: ${c.yellow(`skipped — ${artifacts.pdfSkipped}`)}`] : []),
    ...(artifacts.briefHtmlPath ? [`  Brief: ${c.cyan(relativizePath(artifacts.briefHtmlPath, cwd))}`] : []),
    ...(artifacts.briefPdfPath ? [`  Brief PDF: ${c.cyan(relativizePath(artifacts.briefPdfPath, cwd))}`] : []),
    ...(artifacts.briefPdfSkipped
      ? [`  Brief PDF: ${c.yellow(`skipped — ${artifacts.briefPdfSkipped}`)}`]
      : [])
  ];
}

function renderAssessSummary(
  model: CartographyAssessmentModel,
  artifacts: SummaryArtifacts,
  cwd: string,
  deps: AssessCommandDeps,
  executionHonesty?: ExecutionHonestyReport | null
): string {
  const c: Colorizer = pickColorizer(deps.color ?? shouldUseColor(process.env, Boolean(process.stdout.isTTY)));
  const highlights = model.surface_highlights;
  const verdictLine = `${model.verdict.value} (${model.verdict.source})`;
  const surfaceLine =
    highlights.populated_cells > 0
      ? `${highlights.populated_cells}/${highlights.total_cells} cells populated, ` +
        `worst cell ${formatRate(highlights.worst_cell_failure_rate)}` +
        (highlights.most_sensitive_axis ? `, most sensitive \`${highlights.most_sensitive_axis}\`` : "")
      : "no runs placed on the surface";

  const lines = [
    `${c.bold("Assessment generated")}: ${c.cyan(model.protocol.name)}`,
    "",
    c.bold("Result"),
    `  Verdict: ${verdictLine}`,
    `  Runs: ${model.totals.completed_runs}/${model.totals.requested_runs} completed, ` +
      `${model.totals.invariant_failed_runs} invariant-failed (${formatRate(model.totals.invariant_failure_rate)})`,
    `  Risk surface: ${surfaceLine}`,
    `  Safe region: ${safeRegionLine(model)}`,
    ...executionHonestyLines(executionHonesty, c),
    "",
    c.bold("Artifacts"),
    `  Assessment: ${c.cyan(relativizePath(artifacts.jsonPath, cwd))}`,
    `  Report: ${c.cyan(relativizePath(artifacts.mdPath, cwd))}`,
    ...presentationArtifactLines(artifacts, cwd, c),
    "",
    c.bold("Hashes"),
    `  Assessment digest: ${c.cyan(model.assessment_digest)}`,
    c.dim(`  Campaign digest: ${model.reproduction.hashes.campaign_digest}`),
    c.dim(`  risk-surface.json sha256: ${model.reproduction.hashes.surface_sha256}`),
    "",
    c.bold("Next"),
    `  ${c.cyan(`riptide review ${shellQuote(relativizePath(artifacts.campaignRootPath, cwd))}`)}`,
    "",
    c.bold("Boundary"),
    c.dim(
      "  Simulation evidence over the campaign's declared, fixed-seed region — not audit signoff, " +
        "formal verification, complete protocol safety, or a mainnet prediction."
    ),
    ""
  ];
  return lines.join("\n") + "\n";
}

/** Cold-read lines for the execution-honesty gates (guided-sim only; empty otherwise). */
function executionHonestyLines(
  report: ExecutionHonestyReport | null | undefined,
  c: Colorizer
): string[] {
  if (!report) return [];
  const head = report.status === "blocked" ? c.yellow("blocked") : c.dim("pass");
  const lines = [`  Execution honesty: ${head}`];
  for (const gate of report.gates) {
    const mark = gate.status === "fail" ? c.yellow("✗") : gate.status === "warn" ? c.yellow("!") : c.dim("✓");
    lines.push(`    ${mark} ${gate.id}`);
  }
  return lines;
}

function safeRegionLine(model: CartographyAssessmentModel): string {
  const highlights = model.surface_highlights;
  const threshold = formatRate(highlights.safe_region_threshold);
  switch (highlights.safe_region_status) {
    case "none":
      return `none under the ${threshold} failure-rate threshold`;
    case "entire-region":
      return `entire declared region at or under ${threshold}`;
    default:
      return `bounded region at or under ${threshold}`;
  }
}

/** Cold-read summary for the surface-less correctness shape (no heatmap to report). */
function renderCorrectnessSummary(
  model: AssessmentModel,
  artifacts: SummaryArtifacts,
  cwd: string,
  deps: AssessCommandDeps
): string {
  const c: Colorizer = pickColorizer(deps.color ?? shouldUseColor(process.env, Boolean(process.stdout.isTTY)));
  const gs = model.correctness?.guided_sim ?? null;
  const guidedSimLine = gs
    ? `${gs.flows} flow(s), ${gs.tx_success} tx success, ${gs.expected_errors} expected rejection(s), ` +
      `${gs.unexpected_errors} unexpected, ${gs.panics} panic(s) (status ${gs.status})`
    : "no guided-sim evidence ingested";
  const coveredRows = model.coverage_matrix.filter((row) => row.status === "covered by guided sim").length;

  const lines = [
    `${c.bold("Assessment generated")}: ${c.cyan(model.protocol.name)} ${c.dim("(correctness shape)")}`,
    "",
    c.bold("Result"),
    `  Verdict: ${model.verdict.value} (${model.verdict.source})`,
    `  Guided sim: ${guidedSimLine}`,
    `  Coverage: ${coveredRows} flow(s) covered by guided sim`,
    `  Risk surface: ${c.dim("none — correctness-dominated (no parameter-failure gradient)")}`,
    "",
    c.bold("Artifacts"),
    `  Assessment: ${c.cyan(relativizePath(artifacts.jsonPath, cwd))}`,
    `  Report: ${c.cyan(relativizePath(artifacts.mdPath, cwd))}`,
    ...presentationArtifactLines(artifacts, cwd, c),
    "",
    c.bold("Hashes"),
    `  Assessment digest: ${c.cyan(model.assessment_digest)}`,
    c.dim(`  guided-sim-run.json sha256: ${gs?.sha256 ?? "not emitted"}`),
    "",
    c.bold("Next"),
    `  ${c.cyan(`riptide assess ${shellQuote(relativizePath(artifacts.campaignRootPath, cwd))}`)}`,
    "",
    c.bold("Boundary"),
    c.dim(
      "  Simulation evidence bounded to the assessed guided-sim flows under a fixed seed — not audit signoff, " +
        "formal verification, complete protocol safety, or a mainnet prediction."
    ),
    ""
  ];
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function assessFailure(error: unknown): CommandError {
  if (error instanceof AssessmentIngestError || error instanceof AssessmentInputError) {
    return {
      code: error.code,
      message: oneLineMessage(error.message),
      next: error.hint ?? "fix the file named in the message, then rerun `riptide assess --json`"
    };
  }
  if (error instanceof WriteFailure || error instanceof PdfFailure) {
    return {
      code: error instanceof PdfFailure ? "assess_pdf_failed" : "assess_write_failed",
      message: error.message,
      next: `${error.next}, then rerun \`riptide assess --json\``
    };
  }
  return {
    code: "assess_failed",
    message: oneLineMessage(errMessage(error)),
    next: "check that the campaign root and --out directory are readable and writable, then rerun `riptide assess --json`"
  };
}

/**
 * Fold an {@link AssessmentIngestError}'s separate `hint` into its message as a
 * `next:` line so the message-first renderer surfaces the actionable next step,
 * matching the rest of the CLI's error UX. {@link AssessmentInputError} already
 * embeds its hint at construction, so it passes through untouched.
 */
function withHint(error: unknown): unknown {
  if (error instanceof WriteFailure || error instanceof PdfFailure) error.message = `${error.message}\n  next: ${error.next}, then rerun`;
  if (error instanceof AssessmentIngestError && error.hint && !error.message.includes(error.hint)) {
    error.message = `${error.message}\n  next: ${error.hint}`;
  }
  return error;
}

function formatRate(rate: number): string {
  return `${Math.round(rate * 100 * 1_000_000) / 1_000_000}%`;
}

function shellQuote(value: string): string {
  return /[^A-Za-z0-9_./-]/.test(value) ? `'${value.replace(/'/g, "'\\''")}'` : value;
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "ENOENT";
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
