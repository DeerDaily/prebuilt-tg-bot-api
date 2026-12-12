import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  childStatus,
  closeServer,
  killProcessGroupQuietly,
  killQuietly,
  lineReader,
  parseReadyPid,
  processGroup,
  statusWithin,
  unusedPort,
} from "../../scripts/test-helpers.ts";
import { type BotApiOptions, createServer } from "./src/api.ts";
import { type RunningProcess, spawnServer } from "./src/process.ts";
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
  ] as const) {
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

async function captureArgv(options: BotApiOptions): Promise<readonly string[]> {
  let seen: readonly string[] | undefined;
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (finish = resolve));
  const server = createServer(options, (flags) => {
    seen = flags;
    return {
      child: { pid: 123 },
      exited,
      stop: () => {
        finish(0);
        return Promise.resolve();
      },
    };
  });
  await server.stop();
  assert.ok(seen !== undefined, "expected launch callback to be called");
  return seen;
}

test("API builds separate argv entries without quoting", async () => {
  assert.deepEqual(
    await captureArgv({
      apiId: 12,
      apiHash: "a b",
      port: 9000,
      host: "127.0.0.2",
      local: true,
      dir: "two words",
      tempDir: "temp dir",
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
      "127.0.0.2",
      "--local",
      "--dir",
      "two words",
      "--temp-dir",
      "temp dir",
      "--unknown",
      "",
    ],
  );
  assert.deepEqual(
    await captureArgv({
      apiId: 12,
      apiHash: "test",
    }),
    [
      "--api-id",
      "12",
      "--api-hash",
      "test",
      "--http-port",
      "8081",
      "--http-ip-address",
      "127.0.0.1",
    ],
  );
  assert.deepEqual(
    await captureArgv({
      apiId: "12",
      apiHash: "test",
      host: "::",
    }),
    [
      "--api-id",
      "12",
      "--api-hash",
      "test",
      "--http-port",
      "8081",
      "--http-ip-address",
      "::",
    ],
  );
});

test("API rejects conflicting host and port flags in args before spawning", () => {
  const cases: ReadonlyArray<{
    args: readonly string[];
    offending: string;
    option: "options.port" | "options.host";
  }> = [
    {
      args: ["--http-port", "9000"],
      offending: "--http-port",
      option: "options.port",
    },
    {
      args: ["--http-port=9000"],
      offending: "--http-port=9000",
      option: "options.port",
    },
    { args: ["-p", "9000"], offending: "-p", option: "options.port" },
    { args: ["-p9000"], offending: "-p9000", option: "options.port" },
    {
      args: ["--verbosity=1", "--http-port", "9000"],
      offending: "--http-port",
      option: "options.port",
    },
    {
      args: ["--http-ip-address", "0.0.0.0"],
      offending: "--http-ip-address",
      option: "options.host",
    },
    {
      args: ["--http-ip-address=0.0.0.0"],
      offending: "--http-ip-address=0.0.0.0",
      option: "options.host",
    },
    {
      args: ["--verbosity=1", "--http-ip-address=::1"],
      offending: "--http-ip-address=::1",
      option: "options.host",
    },
  ];
  for (const { args, offending, option } of cases) {
    const check = (error: unknown): boolean => {
      assert.ok(error instanceof RangeError);
      assert.ok(
        error.message.includes(JSON.stringify(offending)),
        `expected ${JSON.stringify(offending)} in ${error.message}`,
      );
      assert.ok(
        error.message.includes(option),
        `expected ${option} in ${error.message}`,
      );
      return true;
    };
    assert.throws(
      () =>
        createServer({ apiId: 1, apiHash: "test", args }, () => {
          throw new Error("must not spawn");
        }),
      check,
    );
  }
});

test("API passes through non-conflicting similar flags in args", async () => {
  const extraArgs = [
    "--http-stat-port=8082",
    "-s8082",
    "--http-stat-ip-address=::1",
    "--http-port-custom",
    "--http-ip-address-custom",
    "--proxy",
    "http://127.0.0.1:8080",
    "--dir=-p",
    "-v3",
  ];
  assert.deepEqual(
    await captureArgv({
      apiId: 12,
      apiHash: "test",
      args: extraArgs,
    }),
    [
      "--api-id",
      "12",
      "--api-hash",
      "test",
      "--http-port",
      "8081",
      "--http-ip-address",
      "127.0.0.1",
      ...extraArgs,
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
    await server.ready();
  } finally {
    await Promise.all([server.stop(), server.stop()]);
  }
});

test("ready caches readiness across concurrent and subsequent calls", async () => {
  let requests = 0;
  const httpServer = createHttpServer((_req, res) => {
    requests++;
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error_code: 404 }));
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (finish = resolve));
  const server = createServer(
    { apiId: 1, apiHash: "test", port: address.port, readyTimeoutMs: 1_000 },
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
    await Promise.all([server.ready(), server.ready()]);
    await server.ready();
    assert.equal(
      requests,
      1,
      `expected cached readiness to send exactly 1 HTTP probe, got ${requests}`,
    );
  } finally {
    await server.stop();
    await closeServer(httpServer);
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
    await closeServer(httpServer);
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
      await closeServer(httpServer);
    }
  }
});

test("ready rejects a silent TCP listener within the remaining deadline", {
  timeout: 5_000,
}, async (t) => {
  let accepted = 0;
  const sockets = new Set<Socket>();
  const tcpServer = createNetServer((socket) => {
    accepted++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  let server: ReturnType<typeof createServer> | undefined;
  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    await server?.stop();
    if (tcpServer.listening) {
      await closeNetServer(tcpServer, sockets);
    } else {
      for (const socket of sockets) socket.destroy();
    }
  };
  t.after(cleanup);
  tcpServer.listen(0, "127.0.0.1");
  await once(tcpServer, "listening");
  const address = tcpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => (finish = resolve));
  server = createServer(
    { apiId: 1, apiHash: "test", port: address.port, readyTimeoutMs: 40 },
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
    const started = performance.now();
    await assert.rejects(server.ready(), /within 40ms/);
    const elapsed = performance.now() - started;
    assert.ok(
      accepted >= 1,
      "expected readiness probe to connect to the silent TCP listener",
    );
    assert.ok(
      elapsed >= 25,
      `ready() rejected too early before the 40ms deadline (${elapsed.toFixed(1)}ms)`,
    );
    assert.ok(
      elapsed < 220,
      `ready() overran the 40ms deadline (${elapsed.toFixed(1)}ms)`,
    );
  } finally {
    await cleanup();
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
  const tempDir = fs.mkdtempSync(join(tmpdir(), "bot-api-ignore-term-"));
  const termFile = join(tempDir, "term.log");
  const port = await unusedPort();
  let running!: RunningProcess;
  const server = withRuntime(() =>
    createServer(
      {
        apiId: 123,
        apiHash: "test",
        port,
        args: ["--ignore-term", "--term-file", termFile],
        readyTimeoutMs: 2000,
        stopTimeoutMs: 300,
      },
      (flags) => {
        running = spawnServer([fixture, ...flags]);
        return running;
      },
    ),
  );
  t.after(() => {
    killQuietly(server.pid);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  let stopped = false;
  try {
    await server.ready();
    const pid = server.pid;
    assert.ok(pid !== undefined && pid > 0);
    const stopStarted = performance.now();
    await server.stop();
    stopped = true;
    const elapsed = performance.now() - stopStarted;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(
      fs.readFileSync(termFile, "utf8"),
      "SIGTERM\n",
      "Expected SIGTERM to be delivered exactly once before SIGKILL escalation",
    );
    assert.ok(
      elapsed >= 250,
      `Expected stop() to wait for grace period before SIGKILL (${elapsed}ms)`,
    );
    assert.equal(
      await running.exited,
      128 + constants.signals.SIGKILL,
      "Expected child to be terminated by SIGKILL",
    );
  } finally {
    if (!stopped) await server.stop();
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

for (const signal of ["SIGINT", "SIGTERM", "SIGQUIT"] as const) {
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

test("CLI forwards non-quit signals while keeping the server running", {
  skip: process.platform === "win32",
}, async () => {
  const nonQuitSignals = ["SIGHUP", "SIGUSR1", "SIGUSR2"] as const;
  const script = [
    "const counts = { SIGHUP: 0, SIGUSR1: 0, SIGUSR2: 0 };",
    'for (const signal of ["SIGHUP", "SIGUSR1", "SIGUSR2"]) {',
    "  process.on(signal, () => {",
    "    counts[signal]++;",
    '    console.log(signal + " " + counts[signal]);',
    "  });",
    "}",
    'process.on("SIGTERM", () => {',
    "  const ok = Object.values(counts).every((count) => count === 1);",
    "  process.exit(ok ? 42 : 99);",
    "});",
    'console.log("ready " + process.pid);',
    "setTimeout(() => process.exit(77), 5000);",
  ].join("\n");
  const child = spawn(
    process.execPath,
    ["packages/launcher/cli.ts", "-e", script],
    {
      cwd: root,
      env: { ...process.env, TELEGRAM_BOT_API_BINARY: process.execPath },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const status = childStatus(child);
  const output = lineReader(child.stdout);
  let serverPid: number | undefined;
  const stderrDone = new Promise<string>((resolve) => {
    let text = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      text += chunk;
    });
    child.stderr.once("end", () => resolve(text));
    child.stderr.once("close", () => resolve(text));
  });
  try {
    serverPid = parseReadyPid(await output.next());
    for (const signal of nonQuitSignals) {
      child.kill(signal);
      assert.equal(await output.next(), `${signal} 1`);
    }
    child.kill("SIGTERM");
    assert.equal((await statusWithin(status)).code, 42);
    const stderr = await stderrDone;
    assert.doesNotMatch(
      stderr,
      /Debugger listening/,
      `SIGUSR1 must not trigger the Node inspector (stderr: ${JSON.stringify(stderr)})`,
    );
  } finally {
    output.cancel();
    child.stderr.destroy();
    killQuietly(child.pid);
    killQuietly(serverPid);
    await status;
  }
});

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
    server = parseReadyPid(await output.next());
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
    killProcessGroupQuietly(launcher.pid);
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

test("readiness probes loopback for unspecified IPv4 and IPv6 hosts", async () => {
  const probeLoopback = async (
    bindHost: "127.0.0.1" | "::1",
    hosts: ReadonlyArray<string | undefined>,
  ) => {
    let lastHostHeader: string | undefined;
    const httpServer = createHttpServer((req, res) => {
      lastHostHeader = req.headers.host;
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 404 }));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(0, bindHost, () => {
          httpServer.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      httpServer.close();
      const code = (error as NodeJS.ErrnoException).code;
      if (
        bindHost === "::1" &&
        (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT")
      ) {
        return;
      }
      throw error;
    }
    const address = httpServer.address();
    if (!address || typeof address === "string") {
      await closeServer(httpServer);
      throw new Error("Expected TCP address");
    }
    const expectedHostHeader =
      bindHost === "::1"
        ? `[::1]:${address.port}`
        : `127.0.0.1:${address.port}`;
    try {
      for (const host of hosts) {
        lastHostHeader = undefined;
        let finish!: (code: number) => void;
        const exited = new Promise<number>((resolve) => (finish = resolve));
        const server = createServer(
          {
            apiId: 1,
            apiHash: "test",
            host,
            port: address.port,
            readyTimeoutMs: 1_000,
          },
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
          assert.equal(
            lastHostHeader,
            expectedHostHeader,
            `expected Host header ${expectedHostHeader} for host ${String(host)}`,
          );
        } finally {
          await server.stop();
        }
      }
    } finally {
      await closeServer(httpServer);
    }
  };

  await probeLoopback("127.0.0.1", [undefined, "0.0.0.0"]);
  await probeLoopback("::1", [
    "::",
    "::0",
    "0:0:0:0:0:0:0:0",
    "0000::0000",
    "::0.0.0.0",
  ]);
});

test("readiness timeout diagnostics format normalized and explicit hosts", async () => {
  const cases: ReadonlyArray<{ host: string | undefined; expected: string }> = [
    { host: undefined, expected: "http://127.0.0.1:8081/" },
    { host: "0.0.0.0", expected: "http://127.0.0.1:8081/" },
    { host: "::", expected: "http://[::1]:8081/" },
    { host: "::0", expected: "http://[::1]:8081/" },
    { host: "0:0:0:0:0:0:0:0", expected: "http://[::1]:8081/" },
    { host: "0000::0000", expected: "http://[::1]:8081/" },
    { host: "::0.0.0.0", expected: "http://[::1]:8081/" },
    { host: "127.0.0.2", expected: "http://127.0.0.2:8081/" },
    { host: "::1", expected: "http://[::1]:8081/" },
    { host: "2001:db8::1", expected: "http://[2001:db8::1]:8081/" },
    { host: "localhost", expected: "http://localhost:8081/" },
  ];
  for (const { host, expected } of cases) {
    let finish!: (code: number) => void;
    const exited = new Promise<number>((resolve) => (finish = resolve));
    const server = createServer(
      { apiId: 1, apiHash: "test", host, port: 8081, readyTimeoutMs: 0 },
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
      await assert.rejects(server.ready(), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(
          error.message.includes(expected),
          `expected ${expected} in ${error.message}`,
        );
        return true;
      });
    } finally {
      await server.stop();
    }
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
