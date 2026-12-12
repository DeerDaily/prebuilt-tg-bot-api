import { type IncomingMessage, request } from "node:http";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { BotApiOptions, BotApiServer } from "../mod.ts";
import {
  DEFAULT_STOP_TIMEOUT_MS,
  normalizeTimeout,
  type RunningProcess,
} from "./process.ts";

const DEFAULT_READY_TIMEOUT_MS = 30_000;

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

function argumentsFor(
  options: BotApiOptions,
  host: string,
  port: number,
): string[] {
  const extra = options.args ? [...options.args] : [];
  validateExtraArgs(extra);
  const args = [
    "--api-id",
    String(options.apiId),
    "--api-hash",
    options.apiHash,
    "--http-port",
    String(port),
    "--http-ip-address",
    host,
  ];
  if (options.local) args.push("--local");
  if (options.dir !== undefined) args.push("--dir", options.dir);
  if (options.tempDir !== undefined) args.push("--temp-dir", options.tempDir);
  return [...args, ...extra];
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

function readinessHost(host: string): string {
  if (isIP(host) === 4 && host === "0.0.0.0") return "127.0.0.1";
  const baseHost = host.split("%", 1)[0] ?? host;
  if (isIP(host) === 6 && /^[0:.]+$/.test(baseHost)) return "::1";
  return host;
}

/**
 * Internal injection point for lifecycle tests using a script instead of C++.
 * @internal
 */
export function createServer(
  options: BotApiOptions,
  launch: (args: readonly string[], stopTimeoutMs: number) => RunningProcess,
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
  const host = options.host ?? "127.0.0.1";
  const probeHost = readinessHost(host);
  const readyTimeoutMs = normalizeTimeout(
    options.readyTimeoutMs,
    DEFAULT_READY_TIMEOUT_MS,
  );
  const stopTimeoutMs = normalizeTimeout(
    options.stopTimeoutMs,
    DEFAULT_STOP_TIMEOUT_MS,
  );
  const running = launch(argumentsFor(options, host, port), stopTimeoutMs);
  const controller = new AbortController();
  const { signal } = controller;
  const abortOnce = (reason: Error) => {
    if (!signal.aborted) controller.abort(reason);
  };
  void running.exited.then(
    (code) => abortOnce(new Error(`Telegram Bot API exited with code ${code}`)),
    (error) =>
      abortOnce(error instanceof Error ? error : new Error(String(error))),
  );
  let readiness: Promise<void> | undefined;
  return {
    get pid() {
      return running.pid;
    },
    ready() {
      readiness ??= (async () => {
        const deadline = performance.now() + readyTimeoutMs;
        while (performance.now() < deadline) {
          signal.throwIfAborted();
          const remaining = Math.max(0, deadline - performance.now());
          if (
            await connect(probeHost, port, signal, Math.min(250, remaining))
          ) {
            signal.throwIfAborted();
            if (performance.now() < deadline) return;
            break;
          }
          signal.throwIfAborted();
          const waitMs = Math.min(25, deadline - performance.now());
          if (waitMs > 0) {
            try {
              await delay(waitMs, undefined, { signal });
            } catch (error) {
              signal.throwIfAborted();
              throw error;
            }
            signal.throwIfAborted();
          }
        }
        signal.throwIfAborted();
        throw new Error(
          `Telegram Bot API did not respond on http://${formatUrlHost(
            probeHost,
          )}:${port}/ within ${readyTimeoutMs}ms`,
        );
      })();
      return readiness;
    },
    stop() {
      abortOnce(new Error("Telegram Bot API stopped before readiness"));
      return running.stop();
    },
  };
}
