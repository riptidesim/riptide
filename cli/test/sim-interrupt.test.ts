import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runSimRun } from "../src/commands/sim.js";

async function crate(main: string): Promise<string> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "riptide-sim-interrupt-host-"));
  const dir = path.join(cwd, ".riptide", "sim");
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(path.join(dir, "Cargo.toml"), '[package]\nname = "stand-in-sim"\nversion = "0.0.0"\nedition = "2021"\n\n[workspace]\n');
  await writeFile(path.join(dir, "src", "main.rs"), main);
  return cwd;
}

const started = 'std::fs::write(concat!(env!("CARGO_MANIFEST_DIR"), "/started"), "").unwrap();';
const sleep = "std::thread::sleep(std::time::Duration::from_secs(120));";

async function untilStarted(cwd: string): Promise<void> {
  for (let waited = 0; !existsSync(path.join(cwd, ".riptide", "sim", "started")); waited += 100) {
    assert.ok(waited < 180_000, "the sim started");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("a host that survives an interrupt gets each command's signal status and can run the next", async () => {
  // The host keeps its own SIGINT listener, so the signal the CLI re-raises does not end it.
  const host = () => {};
  process.on("SIGINT", host);
  const plain = await crate(`fn main() {\n    ${started}\n    ${sleep}\n}\n`);
  // This sim leaves a process holding its output pipes for 5 s after it is stopped.
  const holding = await crate(
    `fn main() {\n    std::process::Command::new("sleep").arg("5").spawn().unwrap();\n    ${started}\n    ${sleep}\n}\n`
  );
  const quick = await crate('fn main() { println!("done"); }\n');
  try {
    let printed = "";
    const io = (cwd: string) => ({ cwd, stdoutWrite: (chunk: string) => void (printed += chunk), stderrWrite: () => {} });
    const first = runSimRun(".riptide/sim", { json: true }, io(plain));
    const second = runSimRun(".riptide/sim", { json: true }, io(holding));
    await untilStarted(plain);
    await untilStarted(holding);
    const stoppedAt = Date.now();
    process.kill(process.pid, "SIGINT");
    assert.deepEqual(await Promise.all([first, second]), [130, 130], "each interrupted command ends with SIGINT's status");
    assert.ok(Date.now() - stoppedAt < 4_000, "without waiting for a process that holds the pipes");
    assert.equal(printed, "", "and reports nothing for the sims it stopped");
    for (const cwd of [plain, holding]) {
      const left = (await readdir(path.join(cwd, ".riptide", "sim", "target"))).filter((name) => name.startsWith("riptide-run-"));
      assert.deepEqual(left, []);
    }

    assert.equal(await runSimRun(".riptide/sim", { json: true }, io(quick)), 0, "the next command completes");
  } finally {
    process.off("SIGINT", host);
    for (const cwd of [plain, holding, quick]) await rm(cwd, { recursive: true, force: true });
  }
});
