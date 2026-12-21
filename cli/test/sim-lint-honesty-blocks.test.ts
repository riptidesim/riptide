// `sim lint` accepts the manifest the Skill prescribes: a sweep whose axes
// declare who controls them, a positive control on a swept value, and the
// lifecycle flows; and it names a malformed block instead of letting the
// honesty gates read it as absent.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { lintSimManifest } from "../src/sim/manifest.js";

async function lint(toml: string): Promise<{ exitCode: number; codes: string[] }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "riptide-lint-honesty-"));
  await writeFile(path.join(dir, "Riptide.toml"), toml, "utf8");
  const report = await lintSimManifest(dir);
  return {
    exitCode: report.exitCode,
    codes: report.findings.filter((finding) => finding.level === "fail").map((finding) => finding.code)
  };
}

const PRESCRIBED = [
  "[sim.sweep]",
  'name = "donation_multiple"',
  "values = [0, 1, 10]",
  "seeds_per_value = 4",
  'control = "adversary"',
  "",
  "[sim.positive_control]",
  "value = 0",
  "",
  "[sim.lifecycle]",
  'required_flows = ["create_pool", "deposit_liquidity"]',
  "",
  "[sim.cartography]",
  'class = "amm.v1"',
  'risk_objective = "first-depositor donation griefing"',
  ""
].join("\n");

test("sim lint: the manifest the Skill prescribes passes", async () => {
  const { exitCode, codes } = await lint(PRESCRIBED);
  assert.deepEqual(codes, []);
  assert.equal(exitCode, 0);
});

test("sim lint: an axis control outside protocol, market and adversary fails", async () => {
  const { codes } = await lint(PRESCRIBED.replace('control = "adversary"', 'control = "attacker"'));
  assert.deepEqual(codes, ["sweep-control"]);
});

test("sim lint: a multi-axis sweep may declare control per axis", async () => {
  const { codes } = await lint(
    [
      "[sim.sweep]",
      "[[sim.sweep.axes]]",
      'name = "donation_multiple"',
      "values = [0, 1]",
      'control = "adversary"',
      "[[sim.sweep.axes]]",
      'name = "fee_bps"',
      "values = [10, 30]",
      'control = "protocol"',
      ""
    ].join("\n")
  );
  assert.deepEqual(codes, []);
});

test("sim lint: a multi-axis sweep rejects a sweep-level control, which no axis would read", async () => {
  const { codes } = await lint(
    [
      "[sim.sweep]",
      'control = "adversary"',
      "[[sim.sweep.axes]]",
      'name = "donation_multiple"',
      "values = [0, 1]",
      "[[sim.sweep.axes]]",
      'name = "fee_bps"',
      "values = [10, 30]",
      ""
    ].join("\n")
  );
  assert.deepEqual(codes, ["sweep-mixed-form"]);
});

test("sim lint: a positive control must be a swept value of a swept axis", async () => {
  assert.deepEqual(
    (await lint(PRESCRIBED.replace("[sim.positive_control]\nvalue = 0", '[sim.positive_control]\nvalue = "0"'))).codes,
    ["positive-control-value"]
  );
  assert.deepEqual(
    (await lint(PRESCRIBED.replace("[sim.positive_control]\nvalue = 0", "[sim.positive_control]\nvalue = 5"))).codes,
    ["positive-control-unswept"]
  );
  assert.deepEqual(
    (
      await lint(
        PRESCRIBED.replace("[sim.positive_control]\nvalue = 0", '[sim.positive_control]\nparameter = "fee_bps"\nvalue = 0')
      )
    ).codes,
    ["positive-control-unswept"]
  );
});

test("sim lint: lifecycle required_flows must be a non-empty list of flow labels", async () => {
  assert.deepEqual(
    (await lint(PRESCRIBED.replace('required_flows = ["create_pool", "deposit_liquidity"]', "required_flows = []"))).codes,
    ["lifecycle-required-flows"]
  );
  assert.deepEqual(
    (await lint(PRESCRIBED.replace("[sim.lifecycle]", "[sim.lifecycle]\nflows = 1"))).codes,
    ["unknown-key"]
  );
});
