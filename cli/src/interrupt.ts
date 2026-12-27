// What a command does when it is stopped half way: end the processes it
// started, remove what it left, say so, and end with the signal it was sent.

import type { ChildProcess } from "node:child_process";
import { constants } from "node:os";

/**
 * One command's interrupt: the signal that stopped it, and the processes it
 * started, so the interrupt stops only those. Once stopped, the command starts
 * nothing more, reports nothing on stdout, and returns the signal's exit
 * status, so a host that survives the signal can run the next command.
 */
export interface Interrupt {
  signal: NodeJS.Signals | null;
  children: Set<ChildProcess>;
}

/** The exit status a process stopped by `signal` has. */
export function signalExit(signal: NodeJS.Signals): number {
  return 128 + (constants.signals[signal] ?? 0);
}

/**
 * Until the returned function is called, SIGINT, SIGTERM or SIGHUP (its
 * terminal closed) stops the command's processes (forcibly after 5 s), runs
 * `cleanUp`, and ends this process with that signal. A second signal ends it
 * at once.
 */
export function onInterrupt(interrupt: Interrupt, cleanUp: (signal: NodeJS.Signals) => void): () => void {
  const handlers = new Map<NodeJS.Signals, () => void>();
  const remove = () => {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const handler = () => {
      remove();
      interrupt.signal = signal;
      void stop(interrupt.children, signal).then(() => {
        try {
          cleanUp(signal);
        } finally {
          process.kill(process.pid, signal);
        }
      });
    };
    handlers.set(signal, handler);
    process.once(signal, handler);
  }
  return remove;
}

async function stop(children: Set<ChildProcess>, signal: NodeJS.Signals): Promise<void> {
  await Promise.all(
    [...children].map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
          // exit, not close: a process it started may hold the pipes open after it is gone.
          child.once("exit", () => {
            clearTimeout(force);
            resolve();
          });
          child.kill(signal);
        })
    )
  );
}
