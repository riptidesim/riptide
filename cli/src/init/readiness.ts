// What `riptide init` may say about an adapter it just wrote: the verdict of
// the check `riptide readiness` runs on it, plus whether `sim generate` could
// create its tick-0 state. init never claims more than these two agree on.

import path from "node:path";

import { loadAdapter } from "../adapter/resolve.js";
import { checkAdapter } from "../health/index.js";
import { resolveAdapterRuntime, resolveRuntimePath } from "../schemas/adapter.js";
import { readAnchorProgramFacts } from "../sim/anchor-source.js";
import { planGenesis } from "../sim/genesis.js";
import { loadGenericIdl } from "../sim/idl.js";
import { idlForAdapter } from "../sim/optional-accounts.js";

export interface AdapterReadiness {
  /**
   * `rejected`: `riptide readiness` fails the adapter. `needs_setup`: it passes,
   * but accounts must be created at tick 0 before a run does anything. `ready`:
   * it passes and `sim generate` derives the whole tick-0 state.
   */
  status: "rejected" | "needs_setup" | "ready";
  /** Why it is rejected, as readiness words it, with paths from the workspace: people commit the adapter. */
  findings: string[];
  /** Accounts and signers `sim generate` will report in `setup-gaps.json`. */
  setupGaps: number;
  next: string;
}

const REJECTED_NEXT =
  "fix what readiness names, then rerun `riptide readiness --json`; the `/riptide-assess` Skill finishes an adapter init could not";
const SETUP_NEXT =
  "run `riptide sim generate --json`, then create each account in its `setup-gaps.json` at tick 0";
const READY_NEXT = "run `riptide sim generate --json`";

export async function adapterReadiness(name: string, adapterPath: string, workspace: string): Promise<AdapterReadiness> {
  const health = await checkAdapter({ name, path: adapterPath, source: "user-repo-riptide-dir" });
  if (health.load === "fail" || health.lint === "fail") {
    const failed = (health.findings ?? []).filter((finding) => finding.level === "fail");
    const findings = failed.length > 0 ? failed.map((finding) => finding.message) : [health.note ?? "the adapter does not load"];
    return {
      status: "rejected",
      findings: findings.map((finding) => finding.replaceAll(`${workspace}${path.sep}`, "")),
      setupGaps: 0,
      next: health.load === "fail" && health.hint && !health.note?.startsWith("validation failed") ? health.hint : REJECTED_NEXT
    };
  }
  const setupGaps = await countSetupGaps(adapterPath);
  return setupGaps === 0
    ? { status: "ready", findings: [], setupGaps, next: READY_NEXT }
    : { status: "needs_setup", findings: [], setupGaps, next: SETUP_NEXT };
}

async function countSetupGaps(adapterPath: string): Promise<number> {
  const loaded = await loadAdapter(adapterPath);
  if (!loaded.ok) throw new Error(`${adapterPath} no longer loads`);
  const { adapter } = loaded.value;
  if (resolveAdapterRuntime(adapter) !== "generic" || adapter.idl_path === undefined) return 0;
  const idlPath = resolveRuntimePath(adapter.idl_path, adapterPath);
  return planGenesis(adapter, idlForAdapter(await loadGenericIdl(idlPath), adapter), await readAnchorProgramFacts(idlPath)).gaps.length;
}

/** The adapter header's sentence on what the file is good for now. */
export function readinessComment(readiness: AdapterReadiness): string[] {
  switch (readiness.status) {
    case "rejected":
      return [
        "`riptide readiness` rejects this adapter as written:",
        ...readiness.findings.map((finding) => `- ${finding.split("\n")[0]}`),
        "[lineage].unsupported_fields says what each unmapped instruction needs."
      ];
    case "needs_setup":
      return [
        `\`riptide readiness\` accepts this adapter, but it cannot run yet: ${readiness.setupGaps} tick-0 setup`,
        `${readiness.setupGaps === 1 ? "gap is" : "gaps are"} left for the agent, listed in \`setup-gaps.json\` by \`riptide sim generate\`.`
      ];
    case "ready":
      return ["`riptide readiness` accepts this adapter and its tick-0 state is derived: it runs as generated."];
  }
}
