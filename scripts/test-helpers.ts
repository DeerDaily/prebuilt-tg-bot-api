import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, writeFile } from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import { createConnection, createServer as createNetServer } from "node:net";
import process from "node:process";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  type CommandResult,
  command,
  mergeEnv,
  runCommand,
} from "./command.ts";

export interface ExitStatus {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface DenoEnvOptions {
  denoDir: string;
  binaryOverride?: string;
}

export async function unusedPort(): Promise<number> {
  const listener = createNetServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  const { port } = address;
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

export function listening(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (error.code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
  });
}

export function childStatus(child: ChildProcess): Promise<ExitStatus> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      code: child.exitCode,
      signal: child.signalCode,
    });
  }
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

export function statusWithin(
  status: Promise<ExitStatus>,
  timeoutMs = 5_000,
  message = `still running after ${timeoutMs}ms`,
): Promise<ExitStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    status,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Reads stdout line by line; each read fails instead of hanging. */
export function lineReader(stream: Readable) {
  let buffer = "";
  let ended = false;
  let streamError: unknown;
  const waiters: Array<() => void> = [];
  const wake = () => {
    while (waiters.length) waiters.shift()?.();
  };
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    wake();
  });
  stream.on("end", () => {
    ended = true;
    wake();
  });
  stream.on("error", (error) => {
    streamError = error;
    wake();
  });
  return {
    async next(timeoutMs = 5_000): Promise<string> {
      const deadline = performance.now() + timeoutMs;
      while (!buffer.includes("\n")) {
        if (streamError) throw streamError;
        if (ended) throw new Error("output ended");
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error(`no output within ${timeoutMs}ms`);
        let timer: ReturnType<typeof setTimeout> | undefined;
        await new Promise<void>((resolve, reject) => {
          const onWake = () => {
            clearTimeout(timer);
            resolve();
          };
          waiters.push(onWake);
          timer = setTimeout(() => {
            const index = waiters.indexOf(onWake);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error(`no output within ${timeoutMs}ms`));
          }, remaining);
        });
      }
      const index = buffer.indexOf("\n");
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      return line;
    },
    cancel(): void {
      stream.destroy();
    },
  };
}

export function parseReadyPid(line: string): number {
  const match = line.match(/^ready ([1-9]\d*)$/);
  assert.ok(match, `Expected "ready <pid>", got ${JSON.stringify(line)}`);
  const pid = Number(match[1]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0, `Invalid PID: ${line}`);
  return pid;
}

export function killQuietly(
  pid: number | undefined,
  signal: NodeJS.Signals = "SIGKILL",
): void {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, signal);
  } catch {
    /* Already exited. */
  }
}

export function killProcessGroupQuietly(
  pgid: number | undefined,
  signal: NodeJS.Signals = "SIGKILL",
): void {
  // PGID 1 would send to -1 (broadcast on Unix), so require pgid > 1.
  if (pgid === undefined || !Number.isSafeInteger(pgid) || pgid <= 1) return;
  try {
    process.kill(-pgid, signal);
  } catch {
    /* Already exited. */
  }
}

export async function processGroup(pid: number): Promise<number> {
  const stdout = await command("ps", ["-o", "pgid=", "-p", String(pid)]);
  return Number(stdout.trim());
}

export function closeServer(server: HttpServer): Promise<void> {
  const closed = new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  server.closeAllConnections();
  return closed;
}

function denoEnvOverrides(
  options: DenoEnvOptions,
): Record<string, string | undefined> {
  return {
    DENO_DIR: options.denoDir,
    TELEGRAM_BOT_API_BINARY: options.binaryOverride,
  };
}

export function withBinaryOverride<T>(binary: string, fn: () => T): T {
  const previous = process.env.TELEGRAM_BOT_API_BINARY;
  process.env.TELEGRAM_BOT_API_BINARY = binary;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_BOT_API_BINARY;
    else process.env.TELEGRAM_BOT_API_BINARY = previous;
  }
}

export function runDeno(
  args: string[],
  options: DenoEnvOptions & { cwd: string },
): Promise<CommandResult> {
  return runCommand("deno", args, {
    cwd: options.cwd,
    env: denoEnvOverrides(options),
  });
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export async function writePosixFixtureBinary(
  binPath: string,
  fixtureServer: string,
): Promise<void> {
  await writeFile(
    binPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "--help" ]; then',
      '  echo "Telegram Bot API server fixture"',
      '  echo "  --api-id <arg>"',
      "  exit 0",
      "fi",
      `exec ${shQuote(process.execPath)} ${shQuote(fixtureServer)} "$@"`,
      "",
    ].join("\n"),
  );
  if (process.platform !== "win32") {
    await chmod(binPath, 0o755);
  }
}

const upstreamSignalsFixture = fileURLToPath(
  new URL("../packages/launcher/fixtures/upstream_signals.ts", import.meta.url),
);

export async function assertCliPassthrough(
  program: string,
  argsPrefix: readonly string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<void> {
  const passthroughArgs = [
    "",
    "two words",
    "--unknown=1",
    "*",
    "$(not-a-command)",
    '"quoted"',
    "日本語",
  ];
  const result = await runCommand(
    program,
    [
      ...argsPrefix,
      "-e",
      'console.log(JSON.stringify({args:process.argv.slice(1),env:process.env.BOT_API_TEST_VALUE}));console.error("stderr-marker");process.exit(29)',
      "--",
      ...passthroughArgs,
    ],
    {
      cwd: options.cwd,
      env: {
        TELEGRAM_BOT_API_BINARY: process.execPath,
        BOT_API_TEST_VALUE: "inherited",
        ...options.env,
      },
    },
  );
  assert.equal(result.code, 29, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    args: passthroughArgs,
    env: "inherited",
  });
  assert.equal(result.stderr.trim(), "stderr-marker");
}

export async function assertCliGroupSignal(
  program: string,
  argsPrefix: readonly string[],
  signal: "SIGINT" | "SIGTERM",
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<void> {
  const launcher = spawn(program, [...argsPrefix, upstreamSignalsFixture], {
    cwd: options.cwd,
    env: mergeEnv({
      TELEGRAM_BOT_API_BINARY: process.execPath,
      ...options.env,
    }),
    stdio: ["ignore", "pipe", "inherit"],
    detached: true,
  });
  const statusPromise = childStatus(launcher);
  const output = lineReader(launcher.stdout);
  let serverPid: number | undefined;
  try {
    serverPid = parseReadyPid(await output.next());
    assert.notEqual(
      await processGroup(serverPid),
      launcher.pid,
      "Server should run in its own process group",
    );
    const signaledAt = performance.now();
    const pgid = launcher.pid;
    assert.ok(
      pgid !== undefined &&
        Number.isSafeInteger(pgid) &&
        pgid > 1 &&
        pgid <= 0x7fff_ffff,
    );
    process.kill(-pgid, signal);
    assert.equal(await output.next(), `graceful ${signal}`);
    const exitStatus = await statusWithin(
      statusPromise,
      5_000,
      `CLI still running after ${signal}`,
    );
    const waitMs = performance.now() - signaledAt;
    assert.ok(
      waitMs >= 100,
      `CLI exited too early (${waitMs}ms) while child was shutting down`,
    );
    assert.equal(exitStatus.signal, null);
    assert.equal(exitStatus.code, 0);
  } finally {
    if (!serverPid && launcher.exitCode === null) {
      killQuietly(launcher.pid, "SIGTERM");
      await statusWithin(statusPromise, 300).catch(() => {});
    }
    killProcessGroupQuietly(launcher.pid);
    killQuietly(serverPid);
    output.cancel();
    await statusWithin(statusPromise, 500).catch(() => {});
  }
}
