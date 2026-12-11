import { spawn } from "node:child_process";
import { constants } from "node:os";
import process from "node:process";
import { resolveBinary } from "./binary.ts";

type Signal =
  | "SIGINT"
  | "SIGTERM"
  | "SIGQUIT"
  | "SIGHUP"
  | "SIGUSR1"
  | "SIGUSR2"
  | "SIGBREAK"
  | "SIGKILL";

export interface SpawnOptions {
  /**
   * Relay the launcher's signals to the server. Only the CLI owns its process's
   * signals; an application embedding the API keeps its own signal behavior.
   */
  forwardSignals?: boolean;
}

export interface RunningProcess {
  child: { pid: number | undefined };
  exited: Promise<number>;
  stop(timeoutMs?: number): Promise<void>;
}

const windows = process.platform === "win32";
// Every signal upstream handles on POSIX: quit (INT/TERM/QUIT), log reopening
// (USR1/USR2), and HUP, which it deliberately ignores.
const relayed = [
  "SIGINT",
  "SIGTERM",
  "SIGQUIT",
  "SIGHUP",
  "SIGUSR1",
  "SIGUSR2",
] as const;
// Windows console events reach every process attached to the console.
const consoleEvents = ["SIGINT", "SIGBREAK"] as const;
export const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const consoleGraceMs = DEFAULT_STOP_TIMEOUT_MS;

/** Node timers overflow to 1ms above this range. Validate before signalling. */
export function validateTimeout(value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 2_147_483_647) {
    throw new RangeError(
      "timeouts must be finite numbers between 0 and 2147483647ms",
    );
  }
}

export function normalizeTimeout(
  value: number | undefined,
  fallback: number,
): number {
  const resolved = value ?? fallback;
  validateTimeout(resolved);
  return resolved;
}

/** Shared lifecycle for the CLI and programmatic API. */
export function spawnServer(
  args: readonly string[],
  options: SpawnOptions = {},
): RunningProcess {
  const forward = options.forwardSignals ?? false;
  // A terminal sends Ctrl+C to its whole foreground process group, and upstream
  // treats a second quit signal as "exit immediately". Run the server in its own
  // session so the relay below delivers each signal exactly once.
  const detached = forward && !windows;
  const binary = resolveBinary();
  let pid: number | undefined;
  let wait: Promise<number>;
  let kill: (signal: Signal) => void;
  try {
    const child = spawn(binary, [...args], {
      stdio: "inherit",
      shell: false,
      detached,
    });
    pid = child.pid;
    wait = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        resolve(code ?? 128 + (signal ? (constants.signals[signal] ?? 1) : 1)),
      );
    });
    kill = (signal) => {
      // On POSIX, signal the child PID directly instead of child.kill() so
      // Deno's ChildProcess shim does not prematurely record signalCode and
      // mask a graceful exit code 0 as 128 + signal.
      if (!windows && pid !== undefined) {
        process.kill(pid, signal);
      } else {
        child.kill(signal);
      }
    };
  } catch (error) {
    throw new Error(
      `Unable to start Telegram Bot API: ${
        error instanceof Error ? error.message : error
      }`,
      { cause: error },
    );
  }
  let state: "running" | "stopping" | "exited" = "running";
  let shutdown: Promise<void> | undefined;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;
  const signalChild = (signal: Signal) => {
    if (state === "exited") return;
    try {
      // Windows has no deliverable termination signals; Node maps SIGKILL to
      // TerminateProcess.
      kill(windows ? "SIGKILL" : signal);
      if (
        state === "running" &&
        ["SIGINT", "SIGTERM", "SIGQUIT", "SIGKILL"].includes(signal)
      ) {
        state = "stopping";
      }
    } catch (error) {
      // The child can exit between checking its status and sending the signal.
      const code = (error as { code?: unknown })?.code;
      if (
        code !== "ESRCH" &&
        (!(error instanceof Error) ||
          !/ESRCH|No such process|not found|terminated/i.test(error.message))
      )
        throw error;
    }
  };
  const listeners: Array<[Signal, () => void]> = [];
  if (forward && windows) {
    // The console already delivered Ctrl+C/Ctrl+Break to the server. Let it
    // shut down by itself; terminate it only if it outlives the grace period.
    for (const signal of consoleEvents) {
      listeners.push([
        signal,
        () => {
          if (state === "running") state = "stopping"; // The console has already delivered the quit event.
          forceTimer ??= setTimeout(
            () => signalChild("SIGKILL"),
            consoleGraceMs,
          );
        },
      ]);
    }
  } else if (forward) {
    for (const signal of relayed) {
      listeners.push([signal, () => signalChild(signal)]);
    }
  }
  for (const [signal, listener] of listeners) {
    process.on(signal, listener);
  }
  // If the host exits first, ask the server to shut down gracefully by itself.
  const onExit = () => {
    if (state === "running") signalChild("SIGTERM");
  };
  process.on("exit", onExit);
  const exited = wait
    .catch((error: Error) => {
      throw new Error(`Unable to start Telegram Bot API: ${error.message}`, {
        cause: error,
      });
    })
    .finally(() => {
      state = "exited";
      clearTimeout(forceTimer);
      for (const [signal, listener] of listeners) {
        process.off(signal, listener);
      }
      process.off("exit", onExit);
    });
  void exited.catch(() => {});
  return {
    child: { pid },
    exited,
    stop(timeoutMs?: number) {
      let resolvedTimeoutMs: number;
      try {
        resolvedTimeoutMs = normalizeTimeout(
          timeoutMs,
          DEFAULT_STOP_TIMEOUT_MS,
        );
      } catch (error) {
        return Promise.reject(error);
      }
      shutdown ??= (async () => {
        if (state === "exited") {
          await exited;
          return;
        }
        if (state === "running") signalChild("SIGTERM");
        const timer = setTimeout(
          () => signalChild("SIGKILL"),
          resolvedTimeoutMs,
        );
        try {
          await exited;
        } finally {
          clearTimeout(timer);
        }
      })();
      return shutdown;
    },
  };
}
