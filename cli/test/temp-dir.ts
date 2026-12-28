import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Set to keep every folder a test makes, to look at after the run. */
export const KEEP_TEMP_DIRS = "RIPTIDE_KEEP_TEST_DIRS";

const made: string[] = [];

/**
 * A new folder for a test, removed when the test file's process ends, whether
 * its tests pass or fail. Not at the end of each test: tests in a file may
 * share one that the first of them makes.
 */
export async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  if (process.env[KEEP_TEMP_DIRS]) {
    process.stderr.write(`kept ${dir}\n`);
    return dir;
  }
  if (made.length === 0) process.once("exit", removeAll);
  made.push(dir);
  return dir;
}

function removeAll(): void {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      process.stderr.write(`could not remove ${dir}: ${String(error)}\n`);
    }
  }
}
