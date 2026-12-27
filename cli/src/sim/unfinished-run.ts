// `run-unfinished.json`, in a run folder from the moment `sim run --out`
// removes the result that was there until the new one is written. It keeps a
// second run out of the folder, and tells a reader that the folder has no
// result because a run did not finish, not because none was started.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { isRunning, makeFolder, WriteFailure, writeWhole } from "../whole-files.js";

export const UNFINISHED_RUN_FILE = "run-unfinished.json";
const SCHEMA = "run-unfinished.v1";

export interface UnfinishedRun {
  /** The process still running it, or null once it ended. */
  pid: number | null;
  /** How it ended, when the command could say. */
  ended: string | null;
}

/** The run in `runDir` that has not written its result, or null. */
export function unfinishedRun(runDir: string): UnfinishedRun | null {
  let text: string;
  try {
    text = readFileSync(path.join(runDir, UNFINISHED_RUN_FILE), "utf8");
  } catch {
    return null;
  }
  let value: { pid?: unknown; ended?: unknown } = {};
  try {
    value = (JSON.parse(text) ?? {}) as typeof value;
  } catch {
    // Killed while writing this file: unfinished all the same.
  }
  return {
    pid: typeof value.pid === "number" && isRunning(value.pid) ? value.pid : null,
    ended: typeof value.ended === "string" ? value.ended : null
  };
}

/** `is still running (process 41)`, `was stopped by SIGTERM`: what to say about it. */
export function describeUnfinished(run: UnfinishedRun): string {
  if (run.pid !== null) return `is still running (process ${run.pid})`;
  return run.ended ?? "was killed before it wrote its result";
}

/** Take `runDir` for this process, or return the run that has it. */
export function claimRunFolder(runDir: string): UnfinishedRun | null {
  const file = path.join(runDir, UNFINISHED_RUN_FILE);
  const claim = record({ pid: process.pid, ended: null });
  makeFolder(runDir);
  try {
    // An ended run's record gives way; a running one's does not.
    if (unfinishedRun(runDir)?.pid === null) rmSync(file, { force: true });
    writeFileSync(file, claim, { flag: "wx" });
    return null;
  } catch (error) {
    const holder = (error as NodeJS.ErrnoException).code === "EEXIST" ? unfinishedRun(runDir) : null;
    if (holder) return holder;
    rmSync(file, { force: true });
    throw new WriteFailure(file, error);
  }
}

/** Give `runDir` up: with its result written, or saying how the run ended without one. */
export function releaseRunFolder(runDir: string, ended: string | null): void {
  const file = path.join(runDir, UNFINISHED_RUN_FILE);
  if (ended === null) rmSync(file, { force: true });
  else writeWhole(file, record({ pid: null, ended }));
}

function record(run: UnfinishedRun): string {
  return `${JSON.stringify({ schema_version: SCHEMA, ...run }, null, 2)}\n`;
}
