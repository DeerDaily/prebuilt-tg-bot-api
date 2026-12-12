import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import {
  createServer as createHttpServer,
  type Server as HttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { createServer as createNetServer, type Socket } from "node:net";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertCliGroupSignal,
  assertCliPassthrough,
  childStatus,
  closeServer,
  killQuietly,
  lineReader,
  listening,
  parseReadyPid,
  statusWithin,
  unusedPort,
  withBinaryOverride,
} from "../../scripts/test-helpers.ts";
import { type BotApiOptions, startBotApiServer } from "./mod.ts";
import { createServer } from "./src/api.ts";
import { type RunningProcess, spawnServer } from "./src/process.ts";
import { TARGETS, targetById, targetFor } from "./src/targets.ts";

const fixture = fileURLToPath(new URL("./fixtures/server.ts", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));
const missingBinary = join(root, "nonexistent-bot-api-executable-123456");

async function mockServer(
  args: string[] = [],
  readyTimeoutMs = 2000,
  stopTimeoutMs = 100,
) {
  const port = await unusedPort();
  let running!: RunningProcess;
  const server = withBinaryOverride(process.execPath, () =>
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

function controlledProcess(
  onStop?: (
    finish: (code: number) => void,
    exited: Promise<number>,
  ) => Promise<void>,
) {
  const { promise: exited, resolve: finish } = Promise.withResolvers<number>();
  const processHandle: RunningProcess = {
    pid: 123,
    exited,
    stop: () => {
      if (onStop) return onStop(finish, exited);
      finish(0);
      return Promise.resolve();
    },
  };
  return { processHandle, exited, finish };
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

async function withSilentTcp<T>(
  onSocket: (socket: Socket) => void,
  fn: (port: number) => Promise<T>,
): Promise<T> {
  const sockets = new Set<Socket>();
  const tcpServer = createNetServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    onSocket(socket);
  });
  tcpServer.listen(0, "127.0.0.1");
  await once(tcpServer, "listening");
  const address = tcpServer.address();
  assert.ok(address && typeof address !== "string");
  try {
    return await fn(address.port);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) =>
      tcpServer.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

async function captureArgv(options: BotApiOptions): Promise<readonly string[]> {
  let seen: readonly string[] | undefined;
  const ctrl = controlledProcess();
  const server = createServer(options, (flags) => {
    seen = flags;
    return ctrl.processHandle;
  });
  await server.stop();
  assert.ok(seen !== undefined);
  return seen;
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

test("API builds argv without quoting, allows similar flags, and snapshots options", async () => {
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
  const extraArgs = [
    "--http-stat-port=8082",
    "-s8082",
    "--http-stat-ip-address=::1",
    "--http-port-custom",
    "--http-ip-address-custom",
    "--dir=-p",
    "",
  ];
  assert.deepEqual(
    await captureArgv({
      apiId: "12",
      apiHash: "a b",
      port: 9000,
      host: "127.0.0.2",
      local: true,
      dir: "two words",
      tempDir: "temp dir",
      args: extraArgs,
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
      ...extraArgs,
    ],
  );

  // Caller mutations after launch must not affect argv or readiness target.
  const mutableArgs = ["--verbosity=1"];
  const options: BotApiOptions = {
    apiId: 1,
    apiHash: "test",
    host: "127.0.0.1",
    port: 8081,
    args: mutableArgs,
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
  mutableArgs.push("--mutated");
  try {
    await server.ready();
    assert.deepEqual(probed, { host: "127.0.0.1", port: 8081 });
    assert.ok(!seenArgs.includes("--mutated"));
  } finally {
    await server.stop();
  }
});

test("API rejects conflicting host/port flags, invalid ports, and invalid timeouts before spawning", () => {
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
  ];
  withBinaryOverride(missingBinary, () => {
    for (const [args, offending, option] of conflicting) {
      assert.throws(
        () => startBotApiServer({ apiId: 1, apiHash: "test", args }),
        (error: unknown) =>
          error instanceof RangeError &&
          error.message.includes(JSON.stringify(offending)) &&
          error.message.includes(option),
      );
    }
    for (const port of [0, -1, 65536, 1.5, Number.NaN]) {
      assert.throws(
        () => startBotApiServer({ apiId: 1, apiHash: "test", port }),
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
          () => startBotApiServer({ apiId: 1, apiHash: "test", [key]: bad }),
          RangeError,
        );
      }
    }
  });
});

test("CLI preserves arguments, environment, and exit status", () =>
  assertCliPassthrough(process.execPath, ["packages/launcher/cli.ts"], {
    cwd: root,
  }));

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

test("ready rejects early exit and readiness timeout while leaving stop available", async () => {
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
  let httpServer: HttpServer | undefined;
  let boundPort: number | undefined;
  for (const candidate of [6667, 6668, 6669, 6665, 6666, 6000]) {
    const server = createHttpServer((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 404 }));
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

test("ready rejects non-Bot-API HTTP responses and oversized chunked bodies", async () => {
  const responders: Array<(res: ServerResponse) => void> = [
    (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 404 }));
    },
    (res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, error_code: 404 }));
    },
    (res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 500 }));
    },
    (res) => {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not Found");
    },
    (res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.write('{"ok":false,"error_code":404,"pad":"');
      res.write("a".repeat(2500));
      res.end(`${"b".repeat(2500)}"}`);
    },
  ];
  for (const responder of responders) {
    let hits = 0;
    await withHttpServer(
      (_req, res) => {
        hits++;
        responder(res);
      },
      async (port) => {
        const ctrl = controlledProcess();
        const server = createServer(
          { apiId: 1, apiHash: "test", port, readyTimeoutMs: 120 },
          () => ctrl.processHandle,
        );
        try {
          await assert.rejects(server.ready(), /did not respond/);
          assert.ok(
            hits >= 1,
            "Expected readiness probe to reach HTTP responder",
          );
        } finally {
          await server.stop();
        }
      },
    );
  }
});

test("ready rejects a silent TCP listener within the remaining deadline", {
  timeout: 5_000,
}, async () => {
  let accepted = 0;
  await withSilentTcp(
    () => {
      accepted++;
    },
    async (port) => {
      const ctrl = controlledProcess();
      const server = createServer(
        { apiId: 1, apiHash: "test", port, readyTimeoutMs: 40 },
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
        await server.stop();
      }
    },
  );
});

test("ready closes in-flight TCP socket immediately on child exit", {
  timeout: 5_000,
}, async () => {
  const peerClosed = Promise.withResolvers<void>();
  const ctrl = controlledProcess();
  await withSilentTcp(
    (socket) => {
      socket.resume();
      socket.once("close", () => peerClosed.resolve());
      setTimeout(() => ctrl.finish(23), 25);
    },
    async (port) => {
      const server = createServer(
        { apiId: 1, apiHash: "test", port, readyTimeoutMs: 5_000 },
        () => ctrl.processHandle,
      );
      try {
        await assert.rejects(server.ready(), /code 23/);
        await peerClosed.promise;
      } finally {
        await server.stop();
      }
    },
  );
});

test("ready aborts backoff sleep immediately on child exit or stop without advancing timers", {
  timeout: 5_000,
}, async (t) => {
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
    syncBuiltinESMExports();
    try {
      const ready = server.ready();
      let settled = false;
      void ready.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      // Let connect() resolve false and enter the abortable 25ms backoff delay.
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(probes, 1);
      assert.equal(settled, false);

      if (mode === "exit") ctrl.finish(23);
      else void server.stop();

      // Must reject within one unmocked turn before frozen setTimeout advances.
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(
        settled,
        true,
        `ready() stayed pending in backoff sleep after ${mode}`,
      );
      await assert.rejects(
        ready,
        mode === "exit" ? /code 23/ : /stopped before readiness/,
      );
      assert.equal(probes, 1);
    } finally {
      t.mock.timers.reset();
      syncBuiltinESMExports();
      await server.stop();
    }
  }
});

test("readiness and stop preserve deterministic first-cause error ordering and late-probe races", async () => {
  // Late successful probe after stop still rejects ready().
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

  // Real subprocess: stopping aborts a pending readiness wait.
  {
    const never = await mockServer(["--never-listen"]);
    const pendingReady = assert.rejects(
      never.server.ready(),
      /stopped before readiness/,
    );
    await never.server.stop();
    await pendingReady;
  }

  // Stop before ready -> stopped error; stop after early exit -> preserves exit code.
  {
    const ctrl = controlledProcess();
    const server = createServer(
      { apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 },
      () => ctrl.processHandle,
    );
    await server.stop();
    await assert.rejects(server.ready(), /stopped before readiness/);
  }
  {
    const ctrl = controlledProcess(() => Promise.resolve());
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
    const ctrl = controlledProcess(async (_finish, exited) => {
      await exited;
      stopSettled = true;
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
});

test("missing executable rejects ready() and stop() cleanly through public API", async (t) => {
  // Never pass a failed spawn to a native signal API, even on regression.
  const childKill = t.mock.method(ChildProcess.prototype, "kill", () => false);
  const processKill = t.mock.method(process, "kill", () => true);

  // Spawn fails before stop -> both ready() and stop() surface Unable to start.
  const serverA = withBinaryOverride(missingBinary, () =>
    startBotApiServer({ apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 }),
  );
  assert.equal(serverA.pid, undefined);
  await assert.rejects(serverA.ready(), /Unable to start/);
  await assert.rejects(serverA.stop(), /Unable to start/);

  // Stop wins before spawn error -> ready() reports stopped while stop() surfaces Unable to start.
  const serverB = withBinaryOverride(missingBinary, () =>
    startBotApiServer({ apiId: 1, apiHash: "test", readyTimeoutMs: 5_000 }),
  );
  assert.equal(serverB.pid, undefined);
  const readyB = assert.rejects(serverB.ready(), /stopped before readiness/);
  const stopping = serverB.stop();
  assert.equal(serverB.stop(), stopping);
  await Promise.all([readyB, assert.rejects(stopping, /Unable to start/)]);
  assert.equal(childKill.mock.callCount(), 0);
  assert.equal(processKill.mock.callCount(), 0);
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
  const script = `
    const counts = { SIGHUP: 0, SIGUSR1: 0, SIGUSR2: 0 };
    for (const signal of ["SIGHUP", "SIGUSR1", "SIGUSR2"]) {
      process.on(signal, () => { counts[signal]++; console.log(signal + " " + counts[signal]); });
    }
    process.on("SIGTERM", () => process.exit(Object.values(counts).every((c) => c === 1) ? 42 : 99));
    console.log("ready " + process.pid);
    setTimeout(() => process.exit(77), 5000);
  `;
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
    assert.doesNotMatch(await stderrDone, /Debugger listening/);
  } finally {
    output.cancel();
    child.stderr.destroy();
    killQuietly(child.pid);
    killQuietly(serverPid);
    await status;
  }
});

test(
  "terminal Ctrl+C reaches the server exactly once",
  {
    skip: process.platform === "win32",
  },
  () =>
    assertCliGroupSignal(
      process.execPath,
      ["packages/launcher/cli.ts"],
      "SIGINT",
      { cwd: root },
    ),
);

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

test("API leaves host signal handling alone and shuts down gracefully on host exit without double-signalling", {
  skip: process.platform === "win32",
}, async () => {
  // Uncaught host signal terminates the host directly.
  {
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
  }
  // Normal exit signals server once; stop()+exit does not double-signal.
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
  await probeLoopback("::1", ["::", "::0", "0:0:0:0:0:0:0:0", "::0.0.0.0"]);

  for (const [host, expected] of [
    [undefined, "http://127.0.0.1:8081/"],
    ["0.0.0.0", "http://127.0.0.1:8081/"],
    ["::", "http://[::1]:8081/"],
    ["2001:db8::1", "http://[2001:db8::1]:8081/"],
    ["localhost", "http://localhost:8081/"],
  ] as ReadonlyArray<[string | undefined, string]>) {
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
