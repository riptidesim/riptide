// `run-unfinished.json`, in a run folder from the moment `sim run --out`
// removes the result that was there until the new one is in its place. It keeps
// a second run out of the folder, and tells a reader that the folder has no
// result because a run did not finish, not because none was started.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { ownerPid, ownerState, thisProcess, type OwnerState } from "../process-owner.js";
import { makeFolder, WriteFailure, writeWhole } from "../whole-files.js";

export const UNFINISHED_RUN_FILE = "run-unfinished.json";
const SCHEMA = "run-unfinished.v1";

export interface UnfinishedRun {
  /** The process that took the folder, or null once its command said how it ended. */
  process: string | null;
  state: OwnerState;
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
  let value: { process?: unknown; ended?: unknown } = {};
  try {
    value = (JSON.parse(text) ?? {}) as typeof value;
  } catch {
    // Killed while writing this file: unfinished all the same.
  }
  const owner = typeof value.process === "string" ? value.process : null;
  return {
    process: owner,
    state: owner === null ? "ended" : ownerState(owner),
    ended: typeof value.ended === "string" ? value.ended : null
  };
}

/** `is still running (process 41)`, `was stopped by SIGTERM`: what to say about it. */
export function describeUnfinished(run: UnfinishedRun): string {
  if (run.state === "running") return `is still running (process ${ownerPid(run.process!)})`;
  if (run.state === "elsewhere") return "was started in another container or before a restart, and has not written its result";
  return run.ended ?? "was killed before it wrote its result";
}

/** What to do about a run still running in `runDir`, and the way out if there is none. */
export function waitForRun(runDir: string, then: string): string {
  return `wait for it to finish, then ${then}; if no such run exists, delete ${path.join(runDir, UNFINISHED_RUN_FILE)}`;
}

/** Take `runDir` for this process, or return the run still running there. */
export function claimRunFolder(runDir: string): UnfinishedRun | null {
  const file = path.join(runDir, UNFINISHED_RUN_FILE);
  makeFolder(runDir);
  try {
    const there = unfinishedRun(runDir);
    if (there && there.state !== "running") rmSync(file, { force: true });
    writeFileSync(file, record(thisProcess(), null), { flag: "wx" });
    return null;
  } catch (error) {
    const holder = (error as NodeJS.ErrnoException).code === "EEXIST" ? unfinishedRun(runDir) : null;
    if (holder) return holder;
    rmSync(file, { force: true });
    throw new WriteFailure(file, error);
  }
}

/** Give `runDir` up: with its result in place (null), or saying how the run ended without one. */
export function releaseRunFolder(runDir: string, ended: string | null): void {
  // Its mark is gone when someone deleted it or a run in another container took
  // the folder: what is there now is not this run's to mark.
  if (unfinishedRun(runDir)?.process !== thisProcess()) return;
  const file = path.join(runDir, UNFINISHED_RUN_FILE);
  if (ended === null) rmSync(file, { force: true });
  else writeWhole(file, record(null, ended));
}

function record(owner: string | null, ended: string | null): string {
  return `${JSON.stringify({ schema_version: SCHEMA, process: owner, ended }, null, 2)}\n`;
}
