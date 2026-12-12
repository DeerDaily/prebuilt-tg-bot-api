import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  type IncomingMessage,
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
  listening,
  parseReadyPid,
  processGroup,
  statusWithin,
  unusedPort,
} from "../../scripts/test-helpers.ts";
import type { BotApiOptions } from "./mod.ts";
import { createServer } from "./src/api.ts";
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

async function mockServer(
  args: string[] = [],
  readyTimeoutMs = 2000,
  stopTimeoutMs = 100,
) {
  const port = await unusedPort();
  let running!: RunningProcess;
  const server = withRuntime(() =>
    createServer(
      {
        apiId: 123,
        apiHash: "test",
        port,
        args,
        readyTimeoutMs,
        stopTimeoutMs,
      },
      (flags, stopTimeout) => {
        running = spawnServer([fixture, ...flags], {
          stopTimeoutMs: stopTimeout,
        });
        return running;
      },
    ),
  );
  return { server, port, running };
}

function controlledProcess(options?: {
  pid?: number | undefined;
  onStop?: (
    finish: (code: number) => void,
    fail: (error: Error) => void,
    exited: Promise<number>,
  ) => Promise<void>;
}) {
  const {
    promise: exited,
    resolve: finish,
    reject: fail,
  } = Promise.withResolvers<number>();
  void exited.catch(() => {});
  const processHandle: RunningProcess = {
    pid: options && "pid" in options ? options.pid : 123,
    exited,
    stop: () => {
      if (options?.onStop) return options.onStop(finish, fail, exited);
      finish(0);
      return Promise.resolve();
    },
  };
  return { processHandle, exited, finish, fail };
}

function pendingProbe() {
  const started = Promise.withResolvers<void>();
  const connect = (
    _host: string,
    _port: number,
    signal: AbortSignal,
  ): Promise<boolean> =>
    new Promise((resolve) => {
      started.resolve();
      signal.addEventListener("abort", () => resolve(false), { once: true });
    });
  return { started: started.promise, connect };
}

async function withHttpServer<T>(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (port: number) => Promise<T>,
  bindHost = "127.0.0.1",
): Promise<T> {
  const httpServer = createHttpServer(handler);
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, bindHost, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    await closeServer(httpServer);
    throw new Error("Expected TCP address");
  }
  try {
    return await fn(address.port);
  } finally {
    await closeServer(httpServer);
  }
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

test("target resolution maps the four supported platforms and rejects others", () => {
  const supported = [
    ["linux", "x64", "telegram-bot-api", "telegram-bot-api-linux-x64"],
    ["linux", "arm64", "telegram-bot-api", "telegram-bot-api-linux-arm64"],
    ["darwin", "arm64", "telegram-bot-api", "telegram-bot-api-darwin-arm64"],
    ["win32", "x64", "telegram-bot-api.exe", "telegram-bot-api-win32-x64.exe"],
  ] as const;
  assert.equal(TARGETS.length, supported.length);
  for (const [os, cpu, binaryName, releaseAssetName] of supported) {
    const id = `${os}-${cpu}`;
    const byPlatform = targetFor(os, cpu);
    assert.deepEqual(byPlatform, targetById(id));
    assert.equal(byPlatform.id, id);
    assert.equal(byPlatform.packageName, `@deerdaily/bot-api-${id}`);
    assert.equal(byPlatform.binaryName, binaryName);
    assert.equal(byPlatform.releaseAssetName, releaseAssetName);
  }
  for (const [os, arch] of [
    ["darwin", "x64"],
    ["win32", "arm64"],
    ["linux", "ia32"],
    ["freebsd", "x64"],
  ] as const) {
    assert.throws(() => targetFor(os, arch), new RegExp(`${os}-${arch}`));
  }
  assert.throws(() => targetById("freebsd-x64"), /freebsd-x64/);
});

async function captureArgv(options: BotApiOptions): Promise<readonly string[]> {
  let seen: readonly string[] | undefined;
  const ctrl = controlledProcess();
  const server = createServer(options, (flags) => {
    seen = flags;
    return ctrl.processHandle;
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
  assert.deepEqual(await captureArgv({ apiId: 12, apiHash: "test" }), [
    "--api-id",
    "12",
    "--api-hash",
    "test",
    "--http-port",
    "8081",
    "--http-ip-address",
    "127.0.0.1",
  ]);
  assert.deepEqual(
    await captureArgv({ apiId: "12", apiHash: "test", host: "::" }),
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

test("API snapshots options before launch so caller mutation cannot redirect readiness probes", async () => {
  const extra = ["--verbosity=1"];
  const options: BotApiOptions = {
    apiId: 1,
    apiHash: "test",
    host: "127.0.0.1",
    port: 8081,
    args: extra,
    readyTimeoutMs: 500,
  };
  let seenArgs: readonly string[] = [];
  let probed: { host: string; port: number } | undefined;
  const ctrl = controlledProcess();
  const server = createServer(
    options,
    (flags) => {
      seenArgs = flags;
      return ctrl.processHandle;
    },
    (host, port) => {
      probed = { host, port };
      return Promise.resolve(true);
    },
  );
  options.host = "127.0.0.2";
  options.port = 9999;
  extra.push("--mutated");
  try {
    await server.ready();
    assert.deepEqual(probed, { host: "127.0.0.1", port: 8081 });
    assert.ok(!seenArgs.includes("--mutated"));
  } finally {
    await server.stop();
  }
});

test("API rejects conflicting host/port flags, invalid ports, and invalid timeouts before spawning", () => {
  const mustNotSpawn = (): RunningProcess => {
    throw new Error("must not spawn");
  };
  const conflicting: ReadonlyArray<[readonly string[], string, string]> = [
    [["--http-port", "9000"], "--http-port", "options.port"],
    [["--http-port=9000"], "--http-port=9000", "options.port"],
    [["-p", "9000"], "-p", "options.port"],
    [["-p9000"], "-p9000", "options.port"],
    [["--verbosity=1", "--http-port", "9000"], "--http-port", "options.port"],
    [["--http-ip-address", "0.0.0.0"], "--http-ip-address", "options.host"],
    [
      ["--http-ip-address=0.0.0.0"],
      "--http-ip-address=0.0.0.0",
      "options.host",
    ],
    [
      ["--verbosity=1", "--http-ip-address=::1"],
      "--http-ip-address=::1",
      "options.host",
    ],
  ];
  for (const [args, offending, option] of conflicting) {
    assert.throws(
      () => createServer({ apiId: 1, apiHash: "test", args }, mustNotSpawn),
      (error: unknown) => {
        assert.ok(error instanceof RangeError);
        assert.ok(error.message.includes(JSON.stringify(offending)));
        assert.ok(error.message.includes(option));
        return true;
      },
    );
  }
  for (const port of [0, -1, 65536, 1.5, Number.NaN]) {
    assert.throws(
      () => createServer({ apiId: 1, apiHash: "test", port }, mustNotSpawn),
      RangeError,
    );
  }
  for (const key of ["readyTimeoutMs", "stopTimeoutMs"] as const) {
    for (const bad of [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2_147_483_648,
    ]) {
      assert.throws(
        () =>
          createServer({ apiId: 1, apiHash: "test", [key]: bad }, mustNotSpawn),
        RangeError,
      );
    }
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
    await captureArgv({ apiId: 12, apiHash: "test", args: extraArgs }),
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
  assert.deepEqual(JSON.parse(stdout), { args, env: "inherited" });
});

test("ready observes listener and stop releases listener and terminates child", async () => {
  const { server, port, running } = await mockServer();
  try {
    assert.ok((server.pid ?? 0) > 0);
    await server.ready();
  } finally {
    await Promise.all([server.stop(), server.stop()]);
  }
  assert.equal(await listening(port), false);
  const exitCode = await running.exited;
  if (process.platform !== "win32") {
    assert.equal(exitCode, 0);
    const pid = server.pid;
    if (pid) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
});

test("ready sends GET / and caches readiness across concurrent and subsequent calls", async () => {
  const seen: Array<{ method: string | undefined; url: string | undefined }> =
    [];
  await withHttpServer(
    (req, res) => {
      seen.push({ method: req.method, url: req.url });
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 404 }));
    },
    async (port) => {
      const ctrl = controlledProcess();
      const server = createServer(
        { apiId: 1, apiHash: "test", port, readyTimeoutMs: 1_000 },
        () => ctrl.processHandle,
      );
      try {
        await Promise.all([server.ready(), server.ready()]);
        await server.ready();
        assert.deepEqual(seen, [{ method: "GET", url: "/" }]);
      } finally {
        await server.stop();
      }
    },
  );
});

test("ready rejects early child exit and readiness timeout leaves stop available", async () => {
  const early = await mockServer(["--exit-early"]);
  try {
    await assert.rejects(early.server.ready(), /code 23/);
  } finally {
    await early.server.stop();
  }

  const slow = await mockServer(["--never-listen"], 100);
  try {
    await assert.rejects(slow.server.ready(), /did not respond/);
  } finally {
    await slow.server.stop();
  }
});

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
  const ctrl = controlledProcess();
  const server = createServer(
    { apiId: 1, apiHash: "test", port: boundPort, readyTimeoutMs: 1000 },
    () => ctrl.processHandle,
  );
  try {
    await server.ready();
  } finally {
    await server.stop();
    await closeServer(httpServer);
  }
});

test("ready rejects non-Bot-API HTTP responses including 200 JSON, wrong fields, malformed JSON, and oversized bodies", async () => {
  const responders: Array<(res: ServerResponse) => void> = [
    // Valid Bot API JSON but wrong status code (isolates statusCode === 404).
    (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 404 }));
    },
    // 404 with ok !== false (isolates ok === false).
    (res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, error_code: 404 }));
    },
    // 404 with wrong error_code (isolates error_code === 404).
    (res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 500 }));
    },
    // 404 with non-JSON body.
    (res) => {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not Found");
    },
    // 404 with valid JSON exceeding the 4 KiB read cap across chunks.
    (res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.write('{"ok":false,"error_code":404,"pad":"');
      res.write("a".repeat(2500));
      res.end(`${"b".repeat(2500)}"}`);
    },
  ];
  for (const responder of responders) {
    await withHttpServer(
      (_req, res) => responder(res),
      async (port) => {
        const ctrl = controlledProcess();
        const server = createServer(
          { apiId: 1, apiHash: "test", port, readyTimeoutMs: 120 },
          () => ctrl.processHandle,
        );
        try {
          await assert.rejects(server.ready(), /did not respond/);
        } finally {
          await server.stop();
        }
      },
    );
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
  const ctrl = controlledProcess();
  server = createServer(
    { apiId: 1, apiHash: "test", port: address.port, readyTimeoutMs: 40 },
    () => ctrl.processHandle,
  );
  try {
    const started = performance.now();
    await assert.rejects(server.ready(), /within 40ms/);
    const elapsed = performance.now() - started;
    assert.ok(accepted >= 1);
    assert.ok(elapsed >= 25, `ready() rejected too early (${elapsed}ms)`);
    assert.ok(elapsed < 220, `ready() overran deadline (${elapsed}ms)`);
  } finally {
    await cleanup();
  }
});

test("ready aborts in-flight TCP probe and backoff sleep immediately on child exit or stop", {
  timeout: 5_000,
}, async (t) => {
  // 1. Real silent TCP listener: child exit closes the client socket before teardown.
  const sockets = new Set<Socket>();
  const peerClosed = Promise.withResolvers<void>();
  const ctrlTcp = controlledProcess();
  const tcpServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.resume();
    socket.once("close", () => {
      sockets.delete(socket);
      peerClosed.resolve();
    });
    setTimeout(() => ctrlTcp.finish(23), 25);
  });
  tcpServer.listen(0, "127.0.0.1");
  await once(tcpServer, "listening");
  const address = tcpServer.address();
  assert.ok(address && typeof address !== "string");
  const tcpTarget = createServer(
    { apiId: 1, apiHash: "test", port: address.port, readyTimeoutMs: 5_000 },
    () => ctrlTcp.processHandle,
  );
  try {
    await assert.rejects(tcpTarget.ready(), /code 23/);
    await peerClosed.promise;
  } finally {
    await tcpTarget.stop();
    await closeNetServer(tcpServer, sockets);
  }

  // 2. Abort during backoff sleep with frozen timers (must reject before advancing timers).
  for (const mode of ["exit", "stop"] as const) {
    const ctrl = controlledProcess();
    let probes = 0;
    const server = createServer(
      { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
      () => ctrl.processHandle,
      () => {
        probes++;
        return Promise.resolve(false);
      },
    );
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const ready = server.ready();
      // Let connect() resolve and enter the abortable 25ms backoff delay.
      await Promise.resolve();
      await Promise.resolve();
      if (mode === "exit") ctrl.finish(23);
      else void server.stop();
      await assert.rejects(
        ready,
        mode === "exit" ? /code 23/ : /stopped before readiness/,
      );
      assert.equal(probes, 1);
    } finally {
      t.mock.timers.reset();
      await server.stop();
    }
  }

  // 3. Stop winning a race against a probe that resolves true must still reject ready().
  {
    const ctrl = controlledProcess();
    const probeGate = Promise.withResolvers<boolean>();
    const server = createServer(
      { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
      () => ctrl.processHandle,
      () => probeGate.promise,
    );
    const ready = server.ready();
    await server.stop();
    probeGate.resolve(true);
    await assert.rejects(ready, /stopped before readiness/);
  }
});

test("readiness and stop preserve deterministic first-cause error ordering", async () => {
  // Real subprocess: stopping aborts a pending readiness wait.
  const never = await mockServer(["--never-listen"]);
  const pendingReady = assert.rejects(
    never.server.ready(),
    /stopped before readiness/,
  );
  await never.server.stop();
  await pendingReady;

  // Stop during in-flight probe (synchronous exit) -> stopped error.
  {
    const ctrl = controlledProcess();
    const probe = pendingProbe();
    const server = createServer(
      { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
      () => ctrl.processHandle,
      probe.connect,
    );
    const ready = assert.rejects(server.ready(), /stopped before readiness/);
    await probe.started;
    await server.stop();
    await ready;
  }

  // Stop before ready -> stopped error.
  {
    const ctrl = controlledProcess();
    const server = createServer(
      { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
      () => ctrl.processHandle,
    );
    await server.stop();
    await assert.rejects(server.ready(), /stopped before readiness/);
  }

  // Stop after early child exit -> preserves exit code error.
  {
    const ctrl = controlledProcess({ onStop: () => Promise.resolve() });
    const server = createServer(
      { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
      () => ctrl.processHandle,
    );
    ctrl.finish(23);
    await ctrl.exited;
    await server.stop();
    await assert.rejects(server.ready(), /code 23/);
  }

  // Stop during ready rejects ready promptly before delayed shutdown completes.
  {
    let stopSettled = false;
    const ctrl = controlledProcess({
      onStop: async (_finish, _fail, exited) => {
        await exited;
        stopSettled = true;
      },
    });
    const probe = pendingProbe();
    const server = createServer(
      { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
      () => ctrl.processHandle,
      probe.connect,
    );
    const ready = server.ready();
    await probe.started;
    const stopping = server.stop();
    await assert.rejects(ready, /stopped before readiness/);
    assert.equal(stopSettled, false);
    ctrl.finish(0);
    await stopping;
    assert.equal(stopSettled, true);
  }

  // Rejected spawn exit before stop -> preserves spawn error for both ready() and stop().
  {
    const ctrl = controlledProcess({
      pid: undefined,
      onStop: async (_finish, _fail, exited) => {
        await exited;
      },
    });
    const server = createServer(
      { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
      () => ctrl.processHandle,
    );
    ctrl.fail(new Error("Unable to start Telegram Bot API: ENOENT"));
    await ctrl.exited.catch(() => {});
    await assert.rejects(server.stop(), /Unable to start/);
    await assert.rejects(server.ready(), /Unable to start/);
  }

  // Rejected spawn exit after stop -> ready keeps stopped error while stop rejects.
  {
    const ctrl = controlledProcess({
      pid: undefined,
      onStop: async (_finish, fail, exited) => {
        fail(new Error("Unable to start Telegram Bot API: ENOENT"));
        await exited;
      },
    });
    const probe = pendingProbe();
    const server = createServer(
      { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
      () => ctrl.processHandle,
      probe.connect,
    );
    const ready = assert.rejects(server.ready(), /stopped before readiness/);
    await probe.started;
    await assert.rejects(server.stop(), /Unable to start/);
    await ready;
  }
});

test("stop escalates once to SIGKILL across concurrent and repeated calls when SIGTERM is ignored", {
  skip: process.platform === "win32",
  timeout: 5_000,
}, async (t) => {
  const tempDir = fs.mkdtempSync(join(tmpdir(), "bot-api-ignore-term-"));
  const termFile = join(tempDir, "term.log");
  const { server, running } = await mockServer(
    ["--ignore-term", "--term-file", termFile],
    2000,
    300,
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
    await Promise.all([server.stop(), server.stop()]);
    await server.stop();
    stopped = true;
    const elapsed = performance.now() - stopStarted;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(fs.readFileSync(termFile, "utf8"), "SIGTERM\n");
    assert.ok(
      elapsed >= 250,
      `Expected stop() to wait for grace period before SIGKILL (${elapsed}ms)`,
    );
    assert.equal(await running.exited, 128 + constants.signals.SIGKILL);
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

test("host exit asks the server to shut down gracefully and does not double-signal during stop", {
  skip: process.platform === "win32",
}, async () => {
  for (const [mode, expectedLines] of [
    ["exit", ["SIGTERM received"]],
    ["stop-exit", ["SIGTERM received", "shutdown complete"]],
  ] as const) {
    const app = host(await unusedPort(), mode);
    const status = childStatus(app);
    const output = lineReader(app.stdout);
    let server: number | undefined;
    try {
      server = JSON.parse(await output.next()).pid;
      assert.equal((await statusWithin(status)).code, 0);
      for (const line of expectedLines) {
        assert.equal(await output.next(), line);
      }
    } finally {
      killQuietly(app.pid);
      killQuietly(server);
      output.cancel();
      await status;
    }
  }
});

test("readiness probes loopback for unspecified IPv4/IPv6 hosts and formats timeout URLs", async () => {
  const probeLoopback = async (
    bindHost: "127.0.0.1" | "::1",
    hosts: ReadonlyArray<string | undefined>,
  ) => {
    let lastHostHeader: string | undefined;
    try {
      await withHttpServer(
        (req, res) => {
          lastHostHeader = req.headers.host;
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error_code: 404 }));
        },
        async (port) => {
          const expectedHostHeader =
            bindHost === "::1" ? `[::1]:${port}` : `127.0.0.1:${port}`;
          for (const host of hosts) {
            lastHostHeader = undefined;
            const ctrl = controlledProcess();
            const server = createServer(
              { apiId: 1, apiHash: "test", host, port, readyTimeoutMs: 1_000 },
              () => ctrl.processHandle,
            );
            try {
              await server.ready();
              assert.equal(lastHostHeader, expectedHostHeader);
            } finally {
              await server.stop();
            }
          }
        },
        bindHost,
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        bindHost === "::1" &&
        (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT")
      ) {
        return;
      }
      throw error;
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

  const urlCases: ReadonlyArray<[string | undefined, string]> = [
    [undefined, "http://127.0.0.1:8081/"],
    ["0.0.0.0", "http://127.0.0.1:8081/"],
    ["::", "http://[::1]:8081/"],
    ["127.0.0.2", "http://127.0.0.2:8081/"],
    ["2001:db8::1", "http://[2001:db8::1]:8081/"],
    ["localhost", "http://localhost:8081/"],
  ];
  for (const [host, expected] of urlCases) {
    const ctrl = controlledProcess();
    const server = createServer(
      { apiId: 1, apiHash: "test", host, port: 8081, readyTimeoutMs: 0 },
      () => ctrl.processHandle,
    );
    try {
      await assert.rejects(
        server.ready(),
        (error: unknown) =>
          error instanceof Error && error.message.includes(expected),
      );
    } finally {
      await server.stop();
    }
  }
});
