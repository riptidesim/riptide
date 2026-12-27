// Names the process that made a file or folder, so that a later command can
// tell what a killed one left from what a running one is using. A process
// number alone cannot: the system gives it out again, and in a container the
// command has the same one at every start.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readlinkSync, statSync } from "node:fs";

/** `<pid>-<where>-<when it started>`, as `OWNER` matches it in a file name. */
export const OWNER = /([1-9]\d*)-([0-9a-f]{8})-([0-9a-f]{8})/;

/**
 * `elsewhere`: in another container, or before this machine last started.
 * Whether it still runs cannot be told from here.
 */
export type OwnerState = "running" | "ended" | "elsewhere";

let self: string | undefined;

/** This process, as an owner. */
export function thisProcess(): string {
  return (self ??= `${process.pid}-${short(whereabouts())}-${short(startOf(process.pid) ?? "")}`);
}

export function ownerState(owner: string): OwnerState {
  const [whole, pid, where, start] = OWNER.exec(owner) ?? [];
  if (whole !== owner) return "ended";
  if (where !== short(whereabouts())) return "elsewhere";
  if (!exists(Number(pid))) return "ended";
  const now = startOf(Number(pid));
  // A process whose start cannot be read is taken to be the one named.
  return now === null || short(now) === start ? "running" : "ended";
}

export function ownerPid(owner: string): number {
  return Number.parseInt(owner, 10);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether nothing uses `target`, a temporary file or folder `owner` made, any
 * more. One from elsewhere may be in use there, so it is kept for a day.
 */
export function isAbandoned(target: string, owner: string): boolean {
  const state = ownerState(owner);
  if (state !== "elsewhere") return state === "ended";
  const made = statSync(target, { throwIfNoEntry: false })?.mtimeMs;
  return made !== undefined && Date.now() - made > DAY_MS;
}

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Another user's process answers EPERM.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The process table a number belongs to. Only Linux has more than one, and says which boot it is. */
function whereabouts(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8") + readlinkSync("/proc/self/ns/pid");
  } catch {
    return "";
  }
}

function startOf(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The name, second, is in parentheses and may hold spaces; the start is field 22.
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
    } catch {
      return null;
    }
  }
  const asked = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  return asked.stdout?.trim() || null;
}

function short(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 8);
}
