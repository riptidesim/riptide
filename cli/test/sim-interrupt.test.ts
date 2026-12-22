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

test("a host that survives an interrupt can run the next sim command", async () => {
  // The host keeps its own SIGINT listener, so the signal the CLI re-raises does not end it.
  const host = () => {};
  process.on("SIGINT", host);
  const sleeping = await crate(
    'fn main() {\n    std::fs::write(concat!(env!("CARGO_MANIFEST_DIR"), "/pid"), "started").unwrap();\n' +
      "    std::thread::sleep(std::time::Duration::from_secs(120));\n}\n"
  );
  const quick = await crate('fn main() { println!("done"); }\n');
  try {
    let printed = "";
    const io = (cwd: string) => ({ cwd, stdoutWrite: (chunk: string) => void (printed += chunk), stderrWrite: () => {} });
    const interrupted = runSimRun(".riptide/sim", { json: true }, io(sleeping));
    for (let waited = 0; !existsSync(path.join(sleeping, ".riptide", "sim", "pid")); waited += 100) {
      assert.ok(waited < 180_000, "the sim started");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    process.kill(process.pid, "SIGINT");
    assert.equal(await interrupted, 130, "the interrupted command ends with SIGINT's status");
    assert.equal(printed, "", "and reports nothing for the sim it stopped");
    const left = (await readdir(path.join(sleeping, ".riptide", "sim", "target"))).filter((name) => name.startsWith("riptide-run-"));
    assert.deepEqual(left, []);

    assert.equal(await runSimRun(".riptide/sim", { json: true }, io(quick)), 0, "the next command completes");
  } finally {
    process.off("SIGINT", host);
    await rm(sleeping, { recursive: true, force: true });
    await rm(quick, { recursive: true, force: true });
  }
});
