import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createListener } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  childStatus,
  killProcessGroupQuietly,
  killQuietly,
  lineReader,
  parseReadyPid,
  statusWithin,
} from "./test-helpers.ts";

const modUrl = new URL("../dist/npm-launcher/mod.js", import.meta.url).href;
const mod = /** @type {typeof import("../packages/launcher/mod.ts")} */ (
  await import(modUrl)
);
const { startBotApiServer } = mod;
const cli = fileURLToPath(
  new URL("../dist/npm-launcher/cli.js", import.meta.url),
);

/** @param {string} value */
function shQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function unusedPort() {
  const listener = createListener();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  const { port } = address;
  await new Promise((resolvePromise) => listener.close(resolvePromise));
  return port;
}

/**
 * @param {string[]} args
 * @param {{ detached?: boolean }} [options]
 */
function launch(args, options = {}) {
  return spawn(process.execPath, [cli, ...args], {
    env: {
      ...process.env,
      TELEGRAM_BOT_API_BINARY: process.execPath,
      BOT_API_TEST_VALUE: "inherited",
    },
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("Node CLI preserves argv, stdout, stderr, environment and exit code", {
  timeout: 10_000,
}, async () => {
  const args = ["", "two words", "--unknown", "$(not-a-command)", "日本語"];
  const child = launch([
    "-e",
    'console.log(JSON.stringify({args:process.argv.slice(1),env:process.env.BOT_API_TEST_VALUE}));console.error("stderr-marker");process.exit(29)',
    "--",
    ...args,
  ]);
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const [code] = await once(child, "close");
  assert.equal(code, 29);
  assert.deepEqual(JSON.parse(stdout), { args, env: "inherited" });
  assert.equal(stderr.trim(), "stderr-marker");
});

test("Node CLI delivers terminal Ctrl+C to the server once", {
  skip: process.platform === "win32",
  timeout: 10_000,
}, async (t) => {
  // A terminal signals its whole foreground process group; model that group.
  const child = launch(
    [
      "-e",
      'let signals=0;process.on("SIGINT",()=>{signals++;if(signals===1)setTimeout(()=>{console.log("signals "+signals);process.exit(signals===1?0:99)},100)});console.log("ready "+process.pid);setInterval(()=>{},1000)',
    ],
    { detached: true },
  );
  /** @type {number | undefined} */
  let server;
  const output = lineReader(child.stdout);
  const childPid = child.pid;
  assert.ok(childPid !== undefined);
  const status = childStatus(child);
  t.after(() => {
    output.cancel();
    killProcessGroupQuietly(childPid);
    killQuietly(server);
  });
  try {
    server = parseReadyPid(await output.next());
    const group = execFileSync("ps", ["-o", "pgid=", "-p", String(server)]);
    assert.notEqual(Number(String(group).trim()), childPid);
    process.kill(-childPid, "SIGINT");
    assert.equal(await output.next(), "signals 1");
    assert.equal((await statusWithin(status)).code, 0);
  } finally {
    output.cancel();
    // Let the launcher relay a quit signal if its child PID was never reported.
    if (!server && child.exitCode === null) {
      killQuietly(childPid, "SIGTERM");
      await statusWithin(status, 300).catch(() => {});
    }
    killProcessGroupQuietly(childPid);
    killQuietly(server);
    await statusWithin(status, 500).catch(() => {});
  }
});

test("Node public entrypoint exports only startBotApiServer and ships a self-contained mod.d.ts", async () => {
  assert.deepEqual(Object.keys(mod), ["startBotApiServer"]);
  const dts = await readFile(
    fileURLToPath(new URL("../dist/npm-launcher/mod.d.ts", import.meta.url)),
    "utf8",
  );
  const pre = ts.preProcessFile(dts, true, true);
  assert.deepEqual(
    {
      importedFiles: pre.importedFiles,
      referencedFiles: pre.referencedFiles,
      typeReferenceDirectives: pre.typeReferenceDirectives,
      libReferenceDirectives: pre.libReferenceDirectives,
      ambientExternalModules: pre.ambientExternalModules ?? [],
    },
    {
      importedFiles: [],
      referencedFiles: [],
      typeReferenceDirectives: [],
      libReferenceDirectives: [],
      ambientExternalModules: [],
    },
    "dist/npm-launcher/mod.d.ts must be self-contained; declare public types in packages/launcher/mod.ts",
  );
  assert.throws(
    () => startBotApiServer({ apiId: 1, apiHash: "test", port: 0 }),
    RangeError,
  );
});

test("Node API readiness and forced shutdown", {
  skip: process.platform === "win32",
  timeout: 10_000,
}, async (t) => {
  const port = await unusedPort();
  const tempDir = await mkdtemp(join(tmpdir(), "bot-api-node-test-"));
  const fixture = join(tempDir, "server.mjs");
  const argvFile = join(tempDir, "argv.json");
  const wrapper = join(tempDir, "fake-bot-api");
  /** @type {import("../packages/launcher/mod.ts").BotApiServer | undefined} */
  let server;
  t.after(async () => {
    killQuietly(server?.pid);
    await rm(tempDir, { recursive: true, force: true });
  });
  try {
    await writeFile(
      fixture,
      [
        'import { writeFileSync } from "node:fs";',
        'import { createServer } from "node:http";',
        'import process from "node:process";',
        "const args = process.argv.slice(2);",
        `writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(args));`,
        'const port = Number(args[args.indexOf("--http-port") + 1]);',
        'const host = args[args.indexOf("--http-ip-address") + 1] ?? "127.0.0.1";',
        "const server = createServer((_req, res) => {",
        '  res.writeHead(404, { "content-type": "application/json" });',
        `  res.end('{"ok":false,"error_code":404,"description":"Not Found"}');`,
        "});",
        "server.listen(port, host);",
        'process.on("SIGTERM", () => {});',
        "",
      ].join("\n"),
    );
    await writeFile(
      wrapper,
      `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(fixture)} "$@"\n`,
    );
    await chmod(wrapper, 0o755);

    const previous = process.env.TELEGRAM_BOT_API_BINARY;
    process.env.TELEGRAM_BOT_API_BINARY = wrapper;
    try {
      server = startBotApiServer({
        apiId: 123,
        apiHash: "a b",
        port,
        host: "localhost",
        local: true,
        dir: "two words",
        tempDir: "temp dir",
        args: ["--extra", ""],
        stopTimeoutMs: 100,
      });
    } finally {
      if (previous === undefined) delete process.env.TELEGRAM_BOT_API_BINARY;
      else process.env.TELEGRAM_BOT_API_BINARY = previous;
    }

    let stopped = false;
    try {
      await server.ready();
      assert.deepEqual(JSON.parse(await readFile(argvFile, "utf8")), [
        "--api-id",
        "123",
        "--api-hash",
        "a b",
        "--http-port",
        String(port),
        "--http-ip-address",
        "localhost",
        "--local",
        "--dir",
        "two words",
        "--temp-dir",
        "temp dir",
        "--extra",
        "",
      ]);
      const pid = server.pid;
      assert.ok(pid !== undefined && pid > 0);
      const stopStarted = performance.now();
      await server.stop();
      stopped = true;
      const elapsed = performance.now() - stopStarted;
      assert.ok(
        elapsed >= 80,
        `Expected stop() to wait for grace period before SIGKILL (${elapsed}ms)`,
      );
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      if (!stopped) await server.stop();
    }
    await server.stop();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Node API reports early binary exit through public entrypoint", {
  timeout: 10_000,
}, async () => {
  const port = await unusedPort();
  const previous = process.env.TELEGRAM_BOT_API_BINARY;
  process.env.TELEGRAM_BOT_API_BINARY = process.execPath;
  /** @type {import("../packages/launcher/mod.ts").BotApiServer} */
  let server;
  try {
    server = startBotApiServer({
      apiId: 123,
      apiHash: "test",
      port,
      readyTimeoutMs: 5_000,
      stopTimeoutMs: 100,
    });
  } finally {
    if (previous === undefined) delete process.env.TELEGRAM_BOT_API_BINARY;
    else process.env.TELEGRAM_BOT_API_BINARY = previous;
  }
  try {
    await assert.rejects(() => server.ready(), /exited with code \d+/);
  } finally {
    await server.stop();
  }
});
