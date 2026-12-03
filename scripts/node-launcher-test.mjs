import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer as createListener } from "node:net";
import { resolve } from "node:path";
import process from "node:process";
import { test } from "node:test";

const { createServer } = await import("../dist/npm-launcher/src/api.js");
const { spawnServer } = await import("../dist/npm-launcher/src/process.js");
const cli = resolve("dist/npm-launcher/cli.js");

function launch(args, options = {}) {
  return spawn(process.execPath, [cli, ...args], {
    env: {
      ...process.env,
      TELEGRAM_BOT_API_BINARY: process.execPath,
      BOT_API_TEST_VALUE: "inherited",
    },
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

test("Node distribution keeps exact optional dependency versions", async () => {
  const pkg = JSON.parse(
    await readFile("dist/npm-launcher/package.json", "utf8"),
  );
  const pin = JSON.parse(await readFile("upstream.json", "utf8"));
  assert.equal(pkg.dependencies, undefined);
  assert.deepEqual(pkg.optionalDependencies, {
    "@deerdaily/bot-api-linux-x64": pin.version,
    "@deerdaily/bot-api-linux-arm64": pin.version,
    "@deerdaily/bot-api-darwin-arm64": pin.version,
    "@deerdaily/bot-api-win32-x64": pin.version,
  });
});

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
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => stdout += chunk);
  child.stderr.on("data", (chunk) => stderr += chunk);
  const [code] = await once(child, "close");
  assert.equal(code, 29);
  assert.deepEqual(JSON.parse(stdout), { args, env: "inherited" });
  assert.equal(stderr.trim(), "stderr-marker");
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`Node CLI forwards ${signal}`, {
    skip: process.platform === "win32",
    timeout: 10_000,
  }, async () => {
    const child = launch([
      "-e",
      `process.on("${signal}",()=>process.exit(42));console.log("ready");setTimeout(()=>process.exit(77),3000)`,
    ]);
    try {
      await once(child.stdout, "data");
      child.kill(signal);
      assert.equal((await once(child, "close"))[0], 42);
    } finally {
      child.kill("SIGKILL");
    }
  });
}

test("Node CLI delivers terminal Ctrl+C to the server once", {
  skip: process.platform === "win32",
  timeout: 10_000,
}, async () => {
  // A terminal signals its whole foreground process group; model that group.
  const child = launch([
    "-e",
    'let signals=0;process.on("SIGINT",()=>{signals++;if(signals===1)setTimeout(()=>{console.log("signals "+signals);process.exit(signals===1?0:99)},100)});console.log(process.pid);setInterval(()=>{},1000)',
  ], { detached: true });
  let server;
  let output = "";
  child.stdout.on("data", (chunk) => output += chunk);
  try {
    server = Number(String((await once(child.stdout, "data"))[0]).trim());
    const group = execFileSync("ps", ["-o", "pgid=", "-p", String(server)]);
    assert.notEqual(Number(String(group).trim()), child.pid);
    process.kill(-child.pid, "SIGINT");
    assert.equal((await once(child, "close"))[0], 0);
    assert.match(output, /\nsignals 1\n$/);
  } finally {
    // Let the launcher relay a quit signal if its child PID was never reported.
    if (!server && child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([
        once(child, "close"),
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
    }
    for (const pid of [-child.pid, server]) {
      try {
        if (pid) process.kill(pid, "SIGKILL");
      } catch { /* Already exited. */ }
    }
  }
});

test(
  "Node API readiness and forced shutdown",
  { timeout: 10_000 },
  async () => {
    const listener = createListener();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const port = listener.address().port;
    await new Promise((resolve) => listener.close(resolve));
    const previous = process.env.TELEGRAM_BOT_API_BINARY;
    process.env.TELEGRAM_BOT_API_BINARY = process.execPath;
    let server;
    try {
      server = createServer(
        { apiId: 123, apiHash: "test", port, stopTimeoutMs: 50 },
        () =>
          spawnServer([
            "-e",
            `require("node:http").createServer((req,res)=>{res.writeHead(404,{"content-type":"application/json"});res.end('{"ok":false,"error_code":404,"description":"Not Found"}')}).listen(${port},"127.0.0.1");process.on("SIGTERM",()=>{});`,
          ]),
      );
    } finally {
      if (previous === undefined) delete process.env.TELEGRAM_BOT_API_BINARY;
      else process.env.TELEGRAM_BOT_API_BINARY = previous;
    }
    try {
      await server.ready();
      assert.ok(server.pid > 0);
    } finally {
      await server.stop();
    }
    await server.stop();
  },
);
