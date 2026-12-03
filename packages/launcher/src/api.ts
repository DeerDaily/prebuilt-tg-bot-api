import { isIP } from "node:net";
import {
  type RunningProcess,
  spawnServer,
  validateTimeout,
} from "./process.ts";

/** Programmatic options. The CLI itself never parses or builds server flags. */
export interface BotApiOptions {
  apiId: number | string;
  apiHash: string;
  port?: number;
  local?: boolean;
  dir?: string;
  tempDir?: string;
  /** Interface on which the server listens; defaults to 127.0.0.1. */
  host?: string;
  /** Additional upstream arguments, passed unchanged after the named options. */
  args?: readonly string[];
  /** Maximum HTTP readiness wait, in milliseconds. Default: 30,000. */
  readyTimeoutMs?: number;
  /** Grace period before forced termination, in milliseconds. Default: 5,000. */
  stopTimeoutMs?: number;
}

/** Handle to one server process. */
export interface BotApiServer {
  /** Undefined only when the operating system could not start the process. */
  readonly pid: number | undefined;
  /** Resolves once the Bot API server responds to its HTTP readiness probe. */
  ready(): Promise<void>;
  /** Terminates the child, escalating to SIGKILL after the grace period. */
  stop(): Promise<void>;
}

/** @internal */
export function argumentsFor(options: BotApiOptions): string[] {
  const args = [
    "--api-id",
    String(options.apiId),
    "--api-hash",
    options.apiHash,
    "--http-port",
    String(options.port ?? 8081),
    "--http-ip-address",
    options.host ?? "127.0.0.1",
  ];
  if (options.local) args.push("--local");
  if (options.dir !== undefined) args.push("--dir", options.dir);
  if (options.tempDir !== undefined) args.push("--temp-dir", options.tempDir);
  return [...args, ...options.args ?? []];
}

function formatUrlHost(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host;
}

async function probe(
  host: string,
  port: number,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<boolean> {
  if (signal.aborted || timeoutMs <= 0) return false;
  const attempt = new AbortController();
  const abort = () => attempt.abort();
  signal.addEventListener("abort", abort, { once: true });
  // Cover connect, response headers, and body reads, capped by the caller's
  // remaining deadline rather than adding a fixed overrun.
  const timer = setTimeout(abort, timeoutMs);
  try {
    const response = await fetch(
      `http://${formatUrlHost(host)}:${port}/`,
      {
        method: "GET",
        redirect: "manual",
        signal: attempt.signal,
      },
    );
    if (response.status !== 404 || !response.body) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 4096) {
          await reader.cancel().catch(() => {});
          return false;
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } catch {
      await reader.cancel().catch(() => {});
      return false;
    }
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return false;
    const record = parsed as Record<string, unknown>;
    return record.ok === false && record.error_code === 404;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

/** @internal */
export function readinessHost(host = "127.0.0.1"): string {
  if (isIP(host) === 4 && host === "0.0.0.0") return "127.0.0.1";
  if (isIP(host) === 6 && /^[0:.]+$/.test(host.split("%")[0])) return "::1";
  return host;
}

/**
 * Start the native server with inherited stdio and environment. The process's
 * own signal handling is left alone: call `stop()` from your shutdown path.
 */
export function startBotApiServer(options: BotApiOptions): BotApiServer {
  return createServer(options, spawnServer);
}

/**
 * Internal injection point for lifecycle tests using a script instead of C++.
 * @internal
 */
export function createServer(
  options: BotApiOptions,
  launch: (args: readonly string[]) => RunningProcess,
  connect: (
    host: string,
    port: number,
    signal: AbortSignal,
    timeoutMs: number,
  ) => Promise<boolean> = probe,
): BotApiServer {
  const port = options.port ?? 8081;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError("port must be between 1 and 65535");
  }
  for (
    const value of [
      options.readyTimeoutMs ?? 30_000,
      options.stopTimeoutMs ?? 5_000,
    ]
  ) {
    validateTimeout(value);
  }
  const running = launch(argumentsFor(options));
  const controller = new AbortController();
  let exitError: Error | undefined;
  void running.exited.then((code) => {
    exitError = new Error(`Telegram Bot API exited with code ${code}`);
    controller.abort();
  }, (error) => {
    exitError = error;
    controller.abort();
  });
  let readiness: Promise<void> | undefined;
  return {
    get pid() {
      return running.child.pid;
    },
    ready() {
      return readiness ??= (async () => {
        const timeout = options.readyTimeoutMs ?? 30_000;
        const deadline = performance.now() + timeout;
        const host = readinessHost(options.host);
        while (performance.now() < deadline) {
          if (exitError) throw exitError;
          if (controller.signal.aborted) {
            throw new Error("Telegram Bot API stopped before readiness");
          }
          const remaining = Math.max(0, deadline - performance.now());
          if (
            await connect(
              host,
              port,
              controller.signal,
              Math.min(250, remaining),
            )
          ) {
            if (exitError) throw exitError;
            if (performance.now() < deadline) return;
            break;
          }
          if (exitError) throw exitError;
          if (controller.signal.aborted) {
            throw new Error("Telegram Bot API stopped before readiness");
          }
          const delay = Math.min(25, deadline - performance.now());
          if (delay > 0) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                controller.signal.removeEventListener("abort", onAbort);
                resolve();
              }, delay);
              const onAbort = () => {
                clearTimeout(timer);
                resolve();
              };
              controller.signal.addEventListener("abort", onAbort, {
                once: true,
              });
            });
          }
        }
        if (exitError) throw exitError;
        if (controller.signal.aborted) {
          throw new Error("Telegram Bot API stopped before readiness");
        }
        throw new Error(
          `Telegram Bot API did not respond on http://${
            formatUrlHost(host)
          }:${port}/ within ${timeout}ms`,
        );
      })();
    },
    stop() {
      controller.abort();
      return running.stop(options.stopTimeoutMs);
    },
  };
}
