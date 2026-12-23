import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compareCodePoints } from "../src/compare.js";

const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");

test("compareCodePoints orders the same under any locale", () => {
  assert.deepEqual(["Zoe", "\u00c5sa", "ana"].sort(compareCodePoints), ["Zoe", "ana", "\u00c5sa"]);
});

test("no source file sorts with localeCompare, whose order depends on the machine's locale", async () => {
  const offenders: string[] = [];
  for (const entry of await readdir(srcDir, { recursive: true })) {
    if (!entry.endsWith(".ts")) continue;
    const text = await readFile(path.join(srcDir, entry), "utf8");
    text.split("\n").forEach((line, index) => {
      if (/\.localeCompare\(/.test(line)) offenders.push(`src/${entry}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, [], "sort with compareCodePoints from src/compare.ts instead");
});
