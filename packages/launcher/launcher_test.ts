import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import {
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import type { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { argumentsFor, createServer, readinessHost } from "./src/api.ts";
import { spawnServer } from "./src/process.ts";
import { TARGETS, targetById, targetFor } from "./src/targets.ts";

const fixture = fileURLToPath(new URL("./fixtures/server.ts", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));

function withRuntime<T>(fn: () => T): T {
  const previous = process.env.TELEGRAM_BOT_API_BINARY;
  process.env.TELEGRAM_BOT_API_BINARY = process.execPath;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_BOT_API_BINARY;
    else process.env.TELEGRAM_BOT_API_BINARY = previous;
  }
}

async function unusedPort(): Promise<number> {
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

async function mockServer(args: string[] = [], readyTimeoutMs = 2000) {
  const port = await unusedPort();
  return withRuntime(() =>
    createServer(
      {
        apiId: 123,
        apiHash: "test",
        port,
        args,
        readyTimeoutMs,
        stopTimeoutMs: 100,
      },
      (flags) => spawnServer([fixture, ...flags]),
    ),
  );
}

interface ExitStatus {
  code: number | null;
  signal: NodeJS.Signals | null;
}

function childStatus(child: ChildProcess): Promise<ExitStatus> {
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

function statusWithin(
  status: Promise<ExitStatus>,
  timeoutMs = 5_000,
): Promise<ExitStatus> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    status,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`still running after ${timeoutMs}ms`)),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Reads stdout line by line; each read fails instead of hanging. */
function lineReader(stream: Readable) {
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

function killQuietly(
  pid: number | undefined,
  signal: NodeJS.Signals = "SIGKILL",
) {
  if (pid === undefined) return;
  try {
    process.kill(pid, signal);
  } catch {
    /* Already exited. */
  }
}

function processGroup(pid: number): Promise<number> {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-o", "pgid=", "-p", String(pid)], (error, stdout) => {
      if (error) reject(error);
      else resolve(Number(stdout.trim()));
    });
  });
}

test("all four supported targets", () => {
  for (const arch of ["x64", "arm64"]) {
    assert.equal(targetFor("linux", arch), `linux-${arch}`);
  }
  assert.equal(targetFor("darwin", "arm64"), "darwin-arm64");
  assert.equal(targetFor("win32", "x64"), "win32-x64");
});

test("unsupported targets name the failing platform", () => {
  for (const [os, arch] of [
    ["darwin", "x64"],
    ["win32", "arm64"],
    ["linux", "ia32"],
    ["freebsd", "x64"],
  ]) {
    assert.throws(() => targetFor(os, arch), new RegExp(`${os}-${arch}`));
  }
});

test("targetById returns descriptors and rejects unknown ids", () => {
  const expected = [
    {
      id: "linux-x64",
      os: "linux",
      cpu: "x64",
      packageName: "@deerdaily/bot-api-linux-x64",
      binaryName: "telegram-bot-api",
      releaseAssetName: "telegram-bot-api-linux-x64",
    },
    {
      id: "linux-arm64",
      os: "linux",
      cpu: "arm64",
      packageName: "@deerdaily/bot-api-linux-arm64",
      binaryName: "telegram-bot-api",
      releaseAssetName: "telegram-bot-api-linux-arm64",
    },
    {
      id: "darwin-arm64",
      os: "darwin",
      cpu: "arm64",
      packageName: "@deerdaily/bot-api-darwin-arm64",
      binaryName: "telegram-bot-api",
      releaseAssetName: "telegram-bot-api-darwin-arm64",
    },
    {
      id: "win32-x64",
      os: "win32",
      cpu: "x64",
      packageName: "@deerdaily/bot-api-win32-x64",
      binaryName: "telegram-bot-api.exe",
      releaseAssetName: "telegram-bot-api-win32-x64.exe",
    },
  ];
  assert.deepEqual(TARGETS, expected);
  for (const descriptor of expected) {
    assert.deepEqual(targetById(descriptor.id), descriptor);
  }
  assert.throws(() => targetById("freebsd-x64"), /freebsd-x64/);
});

let hostTarget: string | undefined;
try {
  hostTarget = targetFor(process.platform, process.arch);
} catch {
  // Unsupported hosts still run targetFor() tests above.
}

test("resolves the installed platform binary and rejects missing ones", {
  skip: !hostTarget,
}, async () => {
  const executable =
    process.platform === "win32" ? "telegram-bot-api.exe" : "telegram-bot-api";
  const rootDir = fs.realpathSync(
    fs.mkdtempSync(join(tmpdir(), "bot-api-binary-")),
  );
  try {
    fs.writeFileSync(
      join(rootDir, "package.json"),
      JSON.stringify({ type: "module" }),
    );
    const pkg = join(
      rootDir,
      "node_modules",
      "@deerdaily",
      `bot-api-${hostTarget}`,
    );
    fs.mkdirSync(join(pkg, "bin"), { recursive: true });
    fs.writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({
        name: `@deerdaily/bot-api-${hostTarget}`,
      }),
    );
    const binary = join(pkg, "bin", executable);
    fs.cpSync(new URL("./src", import.meta.url), join(rootDir, "src"), {
      recursive: true,
    });
    const resolver = (await import(
      pathToFileURL(join(rootDir, "src", "binary.ts")).href
    )) as { resolveBinaryPath(): string };

    assert.throws(
      () => resolver.resolveBinaryPath(),
      new RegExp(`Cannot resolve @deerdaily/bot-api-${hostTarget}`),
    );
    fs.writeFileSync(binary, "");
    assert.equal(resolver.resolveBinaryPath(), binary);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("API builds separate argv entries without quoting", () => {
  assert.deepEqual(
    argumentsFor({
      apiId: 12,
      apiHash: "a b",
      port: 9000,
      local: true,
      dir: "two words",
      args: ["--unknown", ""],
    }),
    [
      "--api-id",
      "12",
      "--api-hash",
      "a b",
      "--http-port",
      "9000",
      "--http-ip-address",
      "127.0.0.1",
      "--local",
      "--dir",
      "two words",
      "--unknown",
      "",
    ],
  );
});

test("CLI preserves arguments, environment, and exit status", async () => {
  const args = [
    "two words",
    "",
    "--unknown=1",
    "*",
    "$(echo unsafe)",
    '"quoted"',
    "日本語",
  ];
  const script =
    "console.log(JSON.stringify({args:process.argv.slice(1),env:process.env.BOT_API_TEST_VALUE})); process.exit(37)";
  const child = spawn(
    process.execPath,
    ["packages/launcher/cli.ts", "-e", script, "--", ...args],
    {
      cwd: root,
      env: {
        ...process.env,
        TELEGRAM_BOT_API_BINARY: process.execPath,
        BOT_API_TEST_VALUE: "inherited",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  const [code] = await once(child, "close");
  assert.equal(code, 37, stderr);
  assert.deepEqual(JSON.parse(stdout), {
    args,
    env: "inherited",
  });
});

test("ready observes listener and stop is idempotent", async () => {
  const server = await mockServer();
  try {
    assert.ok((server.pid ?? 0) > 0);
    assert.equal(server.ready(), server.ready());
    await server.ready();
  } finally {
    await Promise.all([server.stop(), server.stop()]);
  }
});

test("ready rejects early child exit", async () => {
  const server = await mockServer(["--exit-early"]);
  try {
    await assert.rejects(server.ready(), /code 23/);
  } finally {
    await server.stop();
  }
});

test("readiness timeout leaves stop available", async () => {
  const server = await mockServer(["--never-listen"], 100);
  try {
    await assert.rejects(server.ready(), /did not respond/);
  } finally {
    await server.stop();
  }
});

async function closeHttpServer(server: HttpServer): Promise<void> {
  const closed = new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  server.closeAllConnections();
  await closed;
}

async function closeNetServer(
  server: NetServer,
  sockets: Set<Socket>,
): Promise<void> {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

test("ready probes Fetch-blocked ports using node:http", async (t) => {
  const fetchBlockedPorts = [6667, 6668, 6669, 6665, 6666, 6000];
  let httpServer: HttpServer | undefined;
  let boundPort: number | undefined;
  for (const candidate of fetchBlockedPorts) {
    const server = createHttpServer((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          error_code: 404,
          description: "Not Found",
        }),
      );
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(candidate, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      httpServer = server;
      boundPort = candidate;
      break;
    } catch {
      server.close();
    }
  }
  if (!httpServer || boundPort === undefined) {
    t.skip("All candidate Fetch-blocked ports are in use on this host");
    return;
  }
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (finish = resolve));
  const server = createServer(
    { apiId: 1, apiHash: "test", port: boundPort, readyTimeoutMs: 1000 },
    () => ({
      child: { pid: 123 },
      exited,
      stop: () => {
        finish(0);
        return Promise.resolve();
      },
    }),
  );
  try {
    await server.ready();
  } finally {
    await server.stop();
    await closeHttpServer(httpServer);
  }
});

test("ready rejects an unrelated HTTP server on the port", async () => {
  for (const responder of [
    (res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    },
    (res: ServerResponse) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 500 }));
    },
    (res: ServerResponse) => {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not Found");
    },
  ]) {
    const httpServer = createHttpServer((_req, res) => responder(res));
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    const address = httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }
    let finish!: (code: number) => void;
    const exited = new Promise<number>((resolve) => (finish = resolve));
    const server = createServer(
      { apiId: 1, apiHash: "test", port: address.port, readyTimeoutMs: 150 },
      () => ({
        child: { pid: 123 },
        exited,
        stop: () => {
          finish(0);
          return Promise.resolve();
        },
      }),
    );
    try {
      await assert.rejects(server.ready(), /did not respond/);
    } finally {
      await server.stop();
      await closeHttpServer(httpServer);
    }
  }
});

test("ready rejects a TCP listener that accepts without replying", async () => {
  const sockets = new Set<Socket>();
  const tcpServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  tcpServer.listen(0, "127.0.0.1");
  await once(tcpServer, "listening");
  const address = tcpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (finish = resolve));
  const server = createServer(
    { apiId: 1, apiHash: "test", port: address.port, readyTimeoutMs: 150 },
    () => ({
      child: { pid: 123 },
      exited,
      stop: () => {
        finish(0);
        return Promise.resolve();
      },
    }),
  );
  try {
    await assert.rejects(server.ready(), /did not respond/);
  } finally {
    await server.stop();
    await closeNetServer(tcpServer, sockets);
  }
});

test("ready fails fast when child exits during an in-flight probe", async () => {
  const sockets = new Set<Socket>();
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (finish = resolve));
  const tcpServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    // Trigger child exit only once the probe has connected and is waiting.
    setTimeout(() => finish(23), 25);
  });
  tcpServer.listen(0, "127.0.0.1");
  await once(tcpServer, "listening");
  const address = tcpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  const server = createServer(
    { apiId: 1, apiHash: "test", port: address.port, readyTimeoutMs: 5_000 },
    () => ({
      child: { pid: 123 },
      exited,
      stop: () => {
        finish(0);
        return Promise.resolve();
      },
    }),
  );
  const started = performance.now();
  try {
    await assert.rejects(server.ready(), /code 23/);
    assert.ok(
      performance.now() - started < 2_000,
      "ready() should abort promptly when child exits during probe",
    );
  } finally {
    await server.stop();
    await closeNetServer(tcpServer, sockets);
  }
});

test("stopping aborts a pending readiness wait", async () => {
  const server = await mockServer(["--never-listen"]);
  const ready = assert.rejects(server.ready(), /stopped before readiness/);
  await server.stop();
  await ready;
});

test("stop during ready rejects deterministically even when child exits synchronously", async () => {
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (finish = resolve));
  let probeStarted!: () => void;
  const probing = new Promise<void>((resolve) => (probeStarted = resolve));
  const server = createServer(
    { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
    () => ({
      child: { pid: 123 },
      exited,
      stop: () => {
        finish(0);
        return Promise.resolve();
      },
    }),
    (_host, _port, signal) =>
      new Promise<boolean>((resolve) => {
        probeStarted();
        signal.addEventListener("abort", () => resolve(false), { once: true });
      }),
  );
  const ready = assert.rejects(server.ready(), /stopped before readiness/);
  await probing;
  await server.stop();
  await ready;
});

test("stop before ready rejects ready with stopped error", async () => {
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (finish = resolve));
  const server = createServer(
    { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
    () => ({
      child: { pid: 123 },
      exited,
      stop: () => {
        finish(0);
        return Promise.resolve();
      },
    }),
  );
  await server.stop();
  await assert.rejects(server.ready(), /stopped before readiness/);
});

test("stop after early child exit preserves the exit error", async () => {
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (finish = resolve));
  const server = createServer(
    { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
    () => ({
      child: { pid: 123 },
      exited,
      stop: () => Promise.resolve(),
    }),
  );
  finish(23);
  await exited;
  await server.stop();
  await assert.rejects(server.ready(), /code 23/);
});

test("stop during ready rejects ready promptly before delayed shutdown completes", async () => {
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (finish = resolve));
  let probeStarted!: () => void;
  const probing = new Promise<void>((resolve) => (probeStarted = resolve));
  let stopSettled = false;
  const server = createServer(
    { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
    () => ({
      child: { pid: 123 },
      exited,
      stop: async () => {
        await exited;
        stopSettled = true;
      },
    }),
    (_host, _port, signal) =>
      new Promise<boolean>((resolve) => {
        probeStarted();
        signal.addEventListener("abort", () => resolve(false), { once: true });
      }),
  );
  const ready = server.ready();
  await probing;
  const stopping = server.stop();
  await assert.rejects(ready, /stopped before readiness/);
  assert.equal(
    stopSettled,
    false,
    "ready() should reject before delayed shutdown finishes",
  );
  finish(0);
  await stopping;
  assert.equal(stopSettled, true);
});

test("rejected spawn exit before stop preserves spawn error", async () => {
  let fail!: (error: Error) => void;
  const exited = new Promise<number>((_resolve, reject) => (fail = reject));
  const server = createServer(
    { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
    () => ({
      child: { pid: undefined },
      exited,
      stop: async () => {
        await exited;
      },
    }),
  );
  fail(new Error("Unable to start Telegram Bot API: ENOENT"));
  await exited.catch(() => {});
  await assert.rejects(server.stop(), /Unable to start/);
  await assert.rejects(server.ready(), /Unable to start/);
});

test("rejected spawn exit after stop keeps stopped readiness error while stop rejects", async () => {
  let fail!: (error: Error) => void;
  const exited = new Promise<number>((_resolve, reject) => (fail = reject));
  let probeStarted!: () => void;
  const probing = new Promise<void>((resolve) => (probeStarted = resolve));
  const server = createServer(
    { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
    () => ({
      child: { pid: undefined },
      exited,
      stop: async () => {
        fail(new Error("Unable to start Telegram Bot API: ENOENT"));
        await exited;
      },
    }),
    (_host, _port, signal) =>
      new Promise<boolean>((resolve) => {
        probeStarted();
        signal.addEventListener("abort", () => resolve(false), { once: true });
      }),
  );
  const ready = assert.rejects(server.ready(), /stopped before readiness/);
  await probing;
  await assert.rejects(server.stop(), /Unable to start/);
  await ready;
});

test("stop escalates when SIGTERM is ignored", {
  skip: process.platform === "win32",
  timeout: 5_000,
}, async (t) => {
  const server = await mockServer(["--ignore-term"]);
  t.after(() => killQuietly(server.pid));
  try {
    await server.ready();
  } finally {
    await server.stop();
  }
});

test("spawn errors reject instead of hanging", async () => {
  const previous = process.env.TELEGRAM_BOT_API_BINARY;
  process.env.TELEGRAM_BOT_API_BINARY = "nonexistent-bot-api-executable-123456";
  try {
    await assert.rejects(
      async () => await spawnServer([]).exited,
      /Unable to start/,
    );
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_BOT_API_BINARY;
    else process.env.TELEGRAM_BOT_API_BINARY = previous;
  }
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`CLI forwards ${signal} and preserves child exit`, {
    skip: process.platform === "win32",
  }, async () => {
    const script = `process.on("${signal}", () => process.exit(42)); console.log("ready"); setTimeout(() => process.exit(77), 3000);`;
    const child = spawn(
      process.execPath,
      ["packages/launcher/cli.ts", "-e", script],
      {
        cwd: root,
        env: { ...process.env, TELEGRAM_BOT_API_BINARY: process.execPath },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const status = childStatus(child);
    const output = lineReader(child.stdout);
    try {
      assert.equal(await output.next(), "ready");
      child.kill(signal);
      assert.equal((await statusWithin(status)).code, 42);
    } finally {
      output.cancel();
      killQuietly(child.pid);
      await status;
    }
  });
}

test("terminal Ctrl+C reaches the server exactly once", {
  skip: process.platform === "win32",
}, async () => {
  // A terminal signals its whole foreground process group; model that group.
  const launcher = spawn(
    process.execPath,
    [
      "packages/launcher/cli.ts",
      fileURLToPath(new URL("./fixtures/upstream_signals.ts", import.meta.url)),
    ],
    {
      cwd: root,
      env: { ...process.env, TELEGRAM_BOT_API_BINARY: process.execPath },
      stdio: ["ignore", "pipe", "inherit"],
      detached: true,
    },
  );
  const status = childStatus(launcher);
  const output = lineReader(launcher.stdout);
  let server: number | undefined;
  try {
    server = Number((await output.next()).replace("ready ", ""));
    // Sharing the group would deliver Ctrl+C twice. Whether upstream then
    // sees two quit signals is a race, so assert the cause directly.
    assert.notEqual(await processGroup(server), launcher.pid);
    assert.ok(launcher.pid);
    process.kill(-launcher.pid, "SIGINT");
    assert.equal(await output.next(), "graceful SIGINT");
    assert.equal((await statusWithin(status)).code, 0);
  } finally {
    if (!server) {
      killQuietly(launcher.pid, "SIGTERM");
      await statusWithin(status, 500).catch(() => {});
    }
    if (launcher.pid !== undefined) killQuietly(-launcher.pid);
    killQuietly(server);
    output.cancel();
    await status;
  }
});

function host(port: number, mode: "run" | "exit" | "stop-exit") {
  return spawn(
    process.execPath,
    ["packages/launcher/fixtures/host.ts", String(port), mode],
    {
      cwd: root,
      env: { ...process.env, TELEGRAM_BOT_API_BINARY: process.execPath },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
}

test("API leaves the host application's signal handling alone", {
  skip: process.platform === "win32",
}, async () => {
  const app = host(await unusedPort(), "run");
  const status = childStatus(app);
  const output = lineReader(app.stdout);
  let server: number | undefined;
  try {
    server = JSON.parse(await output.next()).pid;
    app.kill("SIGTERM");
    assert.equal((await statusWithin(status)).signal, "SIGTERM");
  } finally {
    killQuietly(app.pid);
    killQuietly(server);
    output.cancel();
    await status;
  }
});

test("host exit asks the server to shut down gracefully", {
  skip: process.platform === "win32",
}, async () => {
  const app = host(await unusedPort(), "exit");
  const status = childStatus(app);
  const output = lineReader(app.stdout);
  let server: number | undefined;
  try {
    server = JSON.parse(await output.next()).pid;
    assert.equal((await statusWithin(status)).code, 0);
    // The orphaned server still writes to the inherited pipe.
    assert.equal(await output.next(), "SIGTERM received");
  } finally {
    killQuietly(app.pid);
    killQuietly(server);
    output.cancel();
    await status;
  }
});

test("readiness maps all unspecified IPv6 spellings to loopback", () => {
  assert.equal(readinessHost(), "127.0.0.1");
  assert.equal(readinessHost("0.0.0.0"), "127.0.0.1");
  for (const host of [
    "::",
    "::0",
    "0:0:0:0:0:0:0:0",
    "0000::0000",
    "::0.0.0.0",
  ])
    assert.equal(readinessHost(host), "::1");
  for (const host of ["127.0.0.2", "::1", "2001:db8::1", "localhost"]) {
    assert.equal(readinessHost(host), host);
  }
});

test("readiness caps a probe at the remaining deadline", async () => {
  let finish!: (code: number) => void;
  const seenTimeouts: number[] = [];
  const exited = new Promise<number>((resolve) => (finish = resolve));
  const server = createServer(
    { apiId: 1, apiHash: "test", readyTimeoutMs: 50 },
    () => ({
      child: { pid: 123 },
      exited,
      stop: () => {
        finish(0);
        return Promise.resolve();
      },
    }),
    async (_host, _port, _signal, timeout) => {
      seenTimeouts.push(timeout);
      await new Promise((resolve) => setTimeout(resolve, timeout + 1));
      return false;
    },
  );
  try {
    await assert.rejects(server.ready(), /within 50ms/);
    assert.ok(seenTimeouts.length > 0, "expected at least one readiness probe");
    assert.ok(
      seenTimeouts.every((timeout) => timeout > 0 && timeout <= 50),
      `expected every probe timeout to be positive and at most 50ms, got [${seenTimeouts.join(", ")}]`,
    );
  } finally {
    await server.stop();
  }
});

test("oversized timeouts are rejected before spawning", () => {
  for (const key of ["readyTimeoutMs", "stopTimeoutMs"]) {
    assert.throws(
      () =>
        createServer(
          { apiId: 1, apiHash: "test", [key]: 2_147_483_648 },
          () => {
            throw new Error("must not spawn");
          },
        ),
      /2147483647/,
    );
  }
});

test("host exit during stop does not send a second quit signal", {
  skip: process.platform === "win32",
}, async () => {
  const app = host(await unusedPort(), "stop-exit");
  const status = childStatus(app);
  const output = lineReader(app.stdout);
  let server: number | undefined;
  try {
    server = JSON.parse(await output.next()).pid;
    assert.equal((await statusWithin(status)).code, 0);
    assert.equal(await output.next(), "SIGTERM received");
    assert.equal(await output.next(), "shutdown complete");
  } finally {
    killQuietly(app.pid);
    killQuietly(server);
    output.cancel();
    await status;
  }
});
