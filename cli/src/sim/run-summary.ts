// What a finished `riptide sim run` tells a person at the terminal: the
// iterations' verdicts, what was sent and what the program refused, what the
// personas skipped and why. `--json` carries the same run as data.
import { compareCodePoints } from "../compare.js";

interface TxOutcome {
  label?: string;
  ok?: boolean;
  expected_error?: boolean;
  error_name?: string | null;
  error?: string | null;
}

interface SkipReason {
  instruction?: string;
  missing?: string;
  needed_for?: string;
  unassigned?: boolean;
  count?: number;
}

interface Iteration {
  iteration?: number;
  seed?: string;
  status?: string;
  error?: string | null;
  invariant_fires?: string[];
  first_failure?: { stage?: string; failure_message?: string } | null;
  tx_outcomes?: TxOutcome[];
  skip_reasons?: SkipReason[];
}

/** The run document's summary, one line each, without colour. */
export function renderRunSummary(doc: { iterations?: Iteration[]; flows_per_iteration?: number }): string[] {
  const iterations = doc.iterations ?? [];
  const lines: string[] = [];
  const statuses = new Map<string, number>();
  for (const iteration of iterations) {
    // An iteration an invariant stopped is what the run exists to find, not a broken sim.
    const status = (iteration.invariant_fires ?? []).length > 0
      ? "breached an invariant"
      : iteration.error
        ? "errored"
        : (iteration.status ?? "unknown");
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
  }
  const verdict = [...statuses.entries()].map(([status, count]) => `${count} ${status}`).join(", ");
  lines.push(`${iterations.length} iterations × ${doc.flows_per_iteration ?? "?"} flows: ${verdict || "none ran"}`);
  const failed = iterations.find((iteration) => iteration.status === "failed" && iteration.first_failure);
  if (failed) {
    lines.push(
      `first failure: iteration ${failed.iteration} (seed ${failed.seed}), ${failed.first_failure!.stage}: ${failed.first_failure!.failure_message}`
    );
  }

  const sent = new Map<string, { ok: number; refused: Map<string, number> }>();
  let unnamed = false;
  for (const outcome of iterations.flatMap((iteration) => iteration.tx_outcomes ?? [])) {
    const label = outcome.label?.startsWith("genesis ") ? "setup" : (outcome.label ?? "?");
    const entry = sent.get(label) ?? { ok: 0, refused: new Map<string, number>() };
    if (outcome.ok) entry.ok += 1;
    else {
      const name = outcome.error_name ?? (outcome.expected_error ? "expected error" : unnamedError(outcome.error));
      if (!outcome.error_name && !outcome.expected_error) unnamed = true;
      entry.refused.set(name, (entry.refused.get(name) ?? 0) + 1);
    }
    sent.set(label, entry);
  }
  if (sent.size > 0) {
    const parts = [...sent.entries()]
      .sort(([a], [b]) => (a === "setup" ? -1 : b === "setup" ? 1 : compareCodePoints(a, b)))
      .map(([label, { ok, refused }]) => {
        const refusals = [...refused.entries()].map(([name, count]) => `${count} ${name}`).join(", ");
        return `${label} ${ok} ok${refusals ? `, refused ${refusals}` : ""}`;
      });
    lines.push(`sent: ${parts.join(" · ")}`);
    if (unnamed) lines.push("  (list the program's errors under `errors` in its IDL to name the codes)");
  } else {
    lines.push("sent: nothing — no flow sent a transaction");
  }

  const skipped = new Map<string, number>();
  for (const reason of iterations.flatMap((iteration) => iteration.skip_reasons ?? [])) {
    const why = reason.unassigned
      ? `\`${reason.missing}\` never given to the actor`
      : reason.missing === reason.needed_for
        ? `\`${reason.missing}\` absent`
        : `\`${reason.missing}\` gone`;
    const key = `${reason.instruction} (${why})`;
    skipped.set(key, (skipped.get(key) ?? 0) + (reason.count ?? 0));
  }
  if (skipped.size > 0) {
    lines.push(
      `skipped: ${[...skipped.entries()]
        .sort(([a], [b]) => compareCodePoints(a, b))
        .map(([key, count]) => `${key.replace(/ \(/, ` ${count} (`)}`)
        .join(" · ")}`
    );
  }
  return lines;
}

/**
 * What a run that passed did not exercise: no action the program accepted in
 * any iteration, or an instruction it refused every time. A run of nothing
 * but refusals passes, since a refusal is not a failure, yet it shows none of
 * the program's behaviour; the same refusal every time is usually setup the
 * program needs (an account no initializer filled) or a scenario that never
 * reaches the instruction's precondition.
 */
export function refusedActionWarnings(doc: { iterations?: Iteration[] }): string[] {
  const byLabel = new Map<string, { ok: number; refused: Map<string, number> }>();
  for (const outcome of (doc.iterations ?? []).flatMap((iteration) => iteration.tx_outcomes ?? [])) {
    if (!outcome.label || outcome.label.startsWith("genesis ") || outcome.expected_error) continue;
    const entry = byLabel.get(outcome.label) ?? { ok: 0, refused: new Map<string, number>() };
    if (outcome.ok) entry.ok += 1;
    else {
      const name = outcome.error_name ?? unnamedError(outcome.error);
      entry.refused.set(name, (entry.refused.get(name) ?? 0) + 1);
    }
    byLabel.set(outcome.label, entry);
  }
  const never = [...byLabel.entries()]
    .filter(([, entry]) => entry.ok === 0 && entry.refused.size > 0)
    .sort(([a], [b]) => compareCodePoints(a, b));
  const describe = ([label, entry]: (typeof never)[number]) => {
    const refusals = [...entry.refused.entries()].sort(([, a], [, b]) => b - a);
    const total = refusals.reduce((sum, [, count]) => sum + count, 0);
    return `\`${label}\` ${total}× (${refusals.map(([name, count]) => `${count} ${name}`).join(", ")})`;
  };
  if (never.length > 0 && never.length === byLabel.size) {
    const errors = new Set(never.flatMap(([, entry]) => [...entry.refused.keys()]));
    return [
      `no action succeeded in any iteration: the program refused ${never.map(describe).join(", ")}, so the run exercised none of its behaviour` +
        (errors.size === 1
          ? "; one error for every action usually means state the program needs was never initialized: build tick 0 with a [genesis] recipe whose steps run the initializers (program_account fixtures for a native program's accounts)"
          : "; read the errors against the setup and the actions' preconditions")
    ];
  }
  return never.map(
    (entry) => `every ${describe(entry)} was refused, so the run never exercised it; check the setup and the scenario reach its precondition`
  );
}

/** What refused a transaction the IDL names no error for: `Custom(4)` from `InstructionError(0, Custom(4))`. */
function unnamedError(error: string | null | undefined): string {
  if (!error) return "unnamed error";
  return /^InstructionError\(\d+, (.+)\)$/.exec(error)?.[1] ?? error;
}
