import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { BotApiServer } from "../packages/launcher/mod.ts";
import { runCommand } from "./command.ts";
import {
  assertCliGroupSignal,
  assertCliPassthrough,
  killQuietly,
  unusedPort,
  withBinaryOverride,
  writePosixFixtureBinary,
} from "./test-helpers.ts";

const modUrl = new URL("../dist/npm-launcher/mod.js", import.meta.url).href;
const mod = (await import(
  modUrl
)) as typeof import("../packages/launcher/mod.ts");
const { startBotApiServer } = mod;
const cli = fileURLToPath(
  new URL("../dist/npm-launcher/cli.js", import.meta.url),
);
const fixtureServer = fileURLToPath(
  new URL("../packages/launcher/fixtures/server.ts", import.meta.url),
);

test(
  "Node CLI preserves argv, stdout, stderr, environment and exit code",
  {
    timeout: 10_000,
  },
  () => assertCliPassthrough(process.execPath, [cli]),
);

test(
  "Node CLI delivers terminal Ctrl+C to the server once",
  {
    skip: process.platform === "win32",
    timeout: 10_000,
  },
  () => assertCliGroupSignal(process.execPath, [cli], "SIGINT"),
);

test("Node public entrypoint exports only startBotApiServer and validates port", () => {
  assert.deepEqual(Object.keys(mod), ["startBotApiServer"]);
  assert.throws(
    () => startBotApiServer({ apiId: 1, apiHash: "test", port: 0 }),
    RangeError,
  );
});

test("Node API readiness, argv forwarding, and forced shutdown", {
  skip: process.platform === "win32",
  timeout: 10_000,
}, async (t) => {
  const port = await unusedPort();
  const tempDir = await mkdtemp(join(tmpdir(), "bot-api-node-test-"));
  const argvFile = join(tempDir, "argv.json");
  const wrapper = join(tempDir, "fake-bot-api");
  let server: BotApiServer | undefined;
  t.after(async () => {
    killQuietly(server?.pid);
    await rm(tempDir, { recursive: true, force: true });
  });
  await writePosixFixtureBinary(wrapper, fixtureServer);
  server = withBinaryOverride(wrapper, () =>
    startBotApiServer({
      apiId: 123,
      apiHash: "a b",
      port,
      host: "localhost",
      local: true,
      dir: "two words",
      tempDir: "temp dir",
      args: ["--ignore-term", "--argv-file", argvFile, "--extra", ""],
      stopTimeoutMs: 100,
    }),
  );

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
      "--ignore-term",
      "--argv-file",
      argvFile,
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
      elapsed >= 80 && elapsed < 2_000,
      `Expected stop() to honor 100ms grace period before SIGKILL (${elapsed}ms)`,
    );
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    if (!stopped) await server.stop();
  }
  await server.stop();
});

test("Node API reports exact early binary exit code through public entrypoint", {
  timeout: 10_000,
}, async (t) => {
  const port = await unusedPort();
  if (process.platform === "win32") {
    const direct = await runCommand(process.execPath, ["--api-id", "123"]);
    assert.notEqual(direct.code, 0);
    const server = withBinaryOverride(process.execPath, () =>
      startBotApiServer({
        apiId: 123,
        apiHash: "test",
        port,
        readyTimeoutMs: 5_000,
        stopTimeoutMs: 100,
      }),
    );
    try {
      await assert.rejects(
        () => server.ready(),
        new RegExp(`exited with code ${direct.code}\\b`),
      );
    } finally {
      await server.stop();
    }
    return;
  }

  const tempDir = await mkdtemp(join(tmpdir(), "bot-api-node-exit-"));
  const wrapper = join(tempDir, "fake-bot-api");
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  await writePosixFixtureBinary(wrapper, fixtureServer);
  const server = withBinaryOverride(wrapper, () =>
    startBotApiServer({
      apiId: 123,
      apiHash: "test",
      port,
      args: ["--exit-early"],
      readyTimeoutMs: 5_000,
      stopTimeoutMs: 100,
    }),
  );
  try {
    await assert.rejects(() => server.ready(), /exited with code 23\b/);
  } finally {
    await server.stop();
  }
});
