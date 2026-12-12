/** Programmatic lifecycle management for the official native Telegram Bot API. @module */
import { createServer } from "./src/api.ts";
import { spawnServer } from "./src/process.ts";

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

/**
 * Start the native server with inherited stdio and environment. The process's
 * own signal handling is left alone: call `stop()` from your shutdown path.
 */
export function startBotApiServer(options: BotApiOptions): BotApiServer {
  return createServer(options, (args, stopTimeoutMs) =>
    spawnServer(args, { stopTimeoutMs }),
  );
}
