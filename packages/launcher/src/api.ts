import { type IncomingMessage, request } from "node:http";
import { isIP } from "node:net";
import {
  DEFAULT_STOP_TIMEOUT_MS,
  normalizeTimeout,
  type RunningProcess,
  spawnServer,
} from "./process.ts";

const DEFAULT_READY_TIMEOUT_MS = 30_000;

type ServerState = "starting" | "ready" | "stopping" | "exited";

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
  /**
   * Additional upstream arguments, passed unchanged after the named options.
   * Host and port flags (`--http-port`, `-p`, `--http-ip-address`) are
   * rejected; use `port` and `host` instead so readiness probing targets the
   * same listener.
   */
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

function validateExtraArgs(args: readonly string[] | undefined): void {
  if (!args) return;
  // Scan each token directly without duplicating upstream's option-arity table
  // or special-casing `--` (upstream rejects non-option arguments anyway).
  for (const arg of args) {
    if (
      arg === "--http-port" ||
      arg.startsWith("--http-port=") ||
      arg.startsWith("-p")
    ) {
      throw new RangeError(
        `options.args must not contain ${JSON.stringify(arg)}; use options.port instead`,
      );
    }
    if (arg === "--http-ip-address" || arg.startsWith("--http-ip-address=")) {
      throw new RangeError(
        `options.args must not contain ${JSON.stringify(arg)}; use options.host instead`,
      );
    }
  }
}

/** @internal */
export function argumentsFor(options: BotApiOptions): string[] {
  validateExtraArgs(options.args);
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
  return [...args, ...(options.args ?? [])];
}

function formatUrlHost(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host;
}

function isPermissionError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error.name === "NotCapable" || error.name === "PermissionDenied")
  );
}

function probe(
  host: string,
  port: number,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (signal.aborted || timeoutMs <= 0) return resolve(false);
    let done = false;
    let response: IncomingMessage | undefined;
    let req: ReturnType<typeof request> | undefined;
    const finish = (ready: boolean, fatalError?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      response?.destroy();
      req?.destroy();
      if (fatalError) reject(fatalError);
      else resolve(ready);
    };
    const abort = () => finish(false);
    signal.addEventListener("abort", abort, { once: true });
    // Cover DNS/connect, response headers, and body reads, capped by the
    // caller's remaining deadline rather than adding a fixed overrun.
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      req = request({
        host,
        port,
        path: "/",
        method: "GET",
        agent: false,
        headers: { connection: "close" },
      });
    } catch (error) {
      finish(false, isPermissionError(error) ? error : undefined);
      return;
    }
    req.on("error", (error) => {
      finish(false, isPermissionError(error) ? error : undefined);
    });
    req.once("response", (res) => {
      response = res;
      res.on("error", (error) => {
        finish(false, isPermissionError(error) ? error : undefined);
      });
      if (res.statusCode !== 404) {
        finish(false);
        return;
      }
      const decoder = new TextDecoder();
      let text = "";
      let total = 0;
      res.on("data", (chunk: Uint8Array | string) => {
        if (done) return;
        const bytes =
          typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
        total += bytes.byteLength;
        if (total > 4096) {
          finish(false);
          return;
        }
        text += decoder.decode(bytes, { stream: true });
      });
      res.once("end", () => {
        if (done) return;
        text += decoder.decode();
        try {
          const parsed: unknown = JSON.parse(text);
          if (!parsed || typeof parsed !== "object") {
            finish(false);
            return;
          }
          const record = parsed as Record<string, unknown>;
          finish(record.ok === false && record.error_code === 404);
        } catch {
          finish(false);
        }
      });
      res.once("close", () => finish(false));
    });
    try {
      req.end();
    } catch (error) {
      finish(false, isPermissionError(error) ? error : undefined);
    }
  });
}

/** @internal */
export function readinessHost(host = "127.0.0.1"): string {
  if (isIP(host) === 4 && host === "0.0.0.0") return "127.0.0.1";
  const baseHost = host.split("%", 1)[0] ?? host;
  if (isIP(host) === 6 && /^[0:.]+$/.test(baseHost)) return "::1";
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
  const readyTimeoutMs = normalizeTimeout(
    options.readyTimeoutMs,
    DEFAULT_READY_TIMEOUT_MS,
  );
  const stopTimeoutMs = normalizeTimeout(
    options.stopTimeoutMs,
    DEFAULT_STOP_TIMEOUT_MS,
  );
  const running = launch(argumentsFor(options));
  const controller = new AbortController();
  let state: ServerState = "starting";
  let readinessFailure: Error | undefined;
  void running.exited.then(
    (code) => {
      if (state === "starting") {
        readinessFailure = new Error(
          `Telegram Bot API exited with code ${code}`,
        );
      }
      state = "exited";
      controller.abort();
    },
    (error) => {
      if (state === "starting") {
        readinessFailure =
          error instanceof Error ? error : new Error(String(error));
      }
      state = "exited";
      controller.abort();
    },
  );
  let readiness: Promise<void> | undefined;
  return {
    get pid() {
      return running.child.pid;
    },
    ready() {
      readiness ??= (async () => {
        const deadline = performance.now() + readyTimeoutMs;
        const host = readinessHost(options.host);
        while (performance.now() < deadline) {
          if (readinessFailure) throw readinessFailure;
          const remaining = Math.max(0, deadline - performance.now());
          if (
            await connect(
              host,
              port,
              controller.signal,
              Math.min(250, remaining),
            )
          ) {
            if (readinessFailure) throw readinessFailure;
            if (performance.now() < deadline) {
              state = "ready";
              return;
            }
            break;
          }
          if (readinessFailure) throw readinessFailure;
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
        if (readinessFailure) throw readinessFailure;
        throw new Error(
          `Telegram Bot API did not respond on http://${formatUrlHost(
            host,
          )}:${port}/ within ${readyTimeoutMs}ms`,
        );
      })();
      return readiness;
    },
    stop() {
      if (state === "starting") {
        state = "stopping";
        readinessFailure = new Error(
          "Telegram Bot API stopped before readiness",
        );
        controller.abort();
      } else if (state === "ready") {
        state = "stopping";
        controller.abort();
      }
      return running.stop(stopTimeoutMs);
    },
  };
}
