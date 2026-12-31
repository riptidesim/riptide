// Writes a file whole or not at all: beside its place first, then renamed into
// it, so neither a kill nor a full disk leaves half a file that reads as one.

import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, realpathSync, chmodSync, writeFileSync } from "node:fs";
import path from "node:path";

import { isAbandoned, OWNER, thisProcess } from "./process-owner.js";

/** A file or folder that could not be written, with what to do about it. */
export class WriteFailure extends Error {
  readonly next: string;
  constructor(target: string, cause: unknown) {
    const { why, next } = explain(target, cause);
    super(`could not write ${target}: ${why}`);
    this.name = "WriteFailure";
    this.next = next;
  }
}

function explain(target: string, cause: unknown): { why: string; next: string } {
  const code = (cause as NodeJS.ErrnoException | null)?.code;
  switch (code) {
    case "ENOSPC":
    case "EDQUOT":
      return { why: "the disk is full", next: `free space on the disk that holds ${target}` };
    case "EROFS":
      return { why: "the disk is read-only", next: `write to a folder on a writable disk instead of ${path.dirname(target)}` };
    case "EACCES":
    case "EPERM":
      return { why: "permission denied", next: `make ${path.dirname(target)} writable, or name another folder` };
    case "ENOTDIR":
    case "EEXIST":
      return { why: "part of that path is a file, not a folder", next: "name a folder that exists or can be created" };
    case "ENOENT":
      return { why: `${path.dirname(target)} does not exist`, next: `create ${path.dirname(target)}` };
    default:
      return {
        why: cause instanceof Error ? cause.message : String(cause),
        next: `check that ${path.dirname(target)} is a folder this user can write to`
      };
  }
}

export function makeFolder(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    throw new WriteFailure(dir, error);
  }
}

export function writeWhole(file: string, data: string | Uint8Array): void {
  writeAllWhole([[file, data]]);
}

/**
 * Write files that belong together. None takes its place until all of them are
 * on disk, so a failure leaves every earlier one as it was.
 */
export function writeAllWhole(files: ReadonlyArray<readonly [file: string, data: string | Uint8Array]>): void {
  const staged: Array<{ from: string; to: string; file: string }> = [];
  let current = "";
  try {
    for (const [file, data] of files) {
      current = file;
      const existing = statSync(file, { throwIfNoEntry: false });
      // A pipe or a device has no place to be renamed into.
      if (existing && !existing.isFile()) {
        writeFileSync(file, data);
        continue;
      }
      const to = existing ? realpathSync(file) : file;
      removeAbandoned(to);
      const from = path.join(path.dirname(to), `.${path.basename(to)}.${thisProcess()}-${randomBytes(4).toString("hex")}.tmp`);
      staged.push({ from, to, file });
      writeFileSync(from, data);
      if (existing) chmodSync(from, existing.mode);
    }
    for (const { from, to, file } of staged) {
      current = file;
      renameSync(from, to);
    }
  } catch (error) {
    for (const { from } of staged) rmSync(from, { force: true });
    throw new WriteFailure(current, error);
  }
}

/** A new folder in `dir` for this process's temporary files; what killed processes left of theirs goes. */
export function temporaryFolder(dir: string, start: string): string {
  removeAbandonedIn(dir, start, "");
  return mkdtempSync(path.join(dir, `${start}${thisProcess()}-`));
}

function removeAbandonedIn(dir: string, start: string, end: string): void {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(start) || !name.endsWith(end)) continue;
    const owner = OWNER.exec(name.slice(start.length));
    const target = path.join(dir, name);
    if (owner?.index === 0 && isAbandoned(target, owner[0])) rmSync(target, { recursive: true, force: true });
  }
}

/** Remove what a killed process left while it was writing `file`. */
function removeAbandoned(file: string): void {
  removeAbandonedIn(path.dirname(file), `.${path.basename(file)}.`, ".tmp");
}
