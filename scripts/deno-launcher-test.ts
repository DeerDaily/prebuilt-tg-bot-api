import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import type { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import type { PackedPackage } from "./assemble.ts";
import { command } from "./command.ts";
import { testRegistry } from "./registry.ts";
import {
  LAUNCHER_PACKAGE,
  PACKAGE_SCOPE,
  TARGETS,
  targetById,
  targetFor,
} from "./targets.ts";

interface ProcessResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runDeno(
  args: string[],
  options: {
    cwd: string;
    denoDir: string;
    binaryOverride?: string;
    extraEnv?: Record<string, string>;
  },
): Promise<ProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    env.DENO_DIR = options.denoDir;
    if (options.binaryOverride !== undefined) {
      env.TELEGRAM_BOT_API_BINARY = options.binaryOverride;
    } else {
      delete env.TELEGRAM_BOT_API_BINARY;
    }
    if (options.extraEnv) Object.assign(env, options.extraEnv);
    const child = spawn("deno", args, {
      cwd: options.cwd,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolvePromise({ code: code ?? (signal ? 1 : 0), stdout, stderr });
    });
  });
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
  await new Promise<void>((resolvePromise, reject) =>
    listener.close((error) => (error ? reject(error) : resolvePromise())),
  );
  return port;
}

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
        await new Promise<void>((resolvePromise, reject) => {
          const onWake = () => {
            clearTimeout(timer);
            resolvePromise();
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

function childStatus(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      code: child.exitCode,
      signal: child.signalCode,
    });
  }
  return new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolvePromise({ code, signal }));
  });
}

function processGroup(pid: number): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    execFile("ps", ["-o", "pgid=", "-p", String(pid)], (error, stdout) => {
      if (error) reject(error);
      else resolvePromise(Number(stdout.trim()));
    });
  });
}

function killQuietly(
  pid: number | undefined,
  signal: NodeJS.Signals = "SIGKILL",
): void {
  if (pid === undefined) return;
  try {
    process.kill(pid, signal);
  } catch {
    /* Already exited. */
  }
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function writePosixFixtureBinary(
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

const root = await mkdtemp(join(tmpdir(), "bot-api-deno-ci-"));
try {
  const cliJs = resolve("dist/npm-launcher/cli.js");
  const modJsUrl = pathToFileURL(resolve("dist/npm-launcher/mod.js")).href;
  const fixtureServer = resolve("packages/launcher/fixtures/server.ts");
  const denoDirFixture = join(root, "deno-dir-fixture");
  const fixtureCwd = join(root, "fixture-cwd");
  await mkdir(fixtureCwd, { recursive: true });

  // 1. Built CLI with minimal documented Deno CLI permissions (no --allow-net).
  const passthroughArgs = [
    "",
    "two words",
    "--unknown",
    "$(not-a-command)",
    "日本語",
  ];
  const cliResult = await runDeno(
    [
      "run",
      "--no-prompt",
      "--allow-read",
      "--allow-env",
      "--allow-run",
      cliJs,
      "-e",
      'console.log(JSON.stringify({args:process.argv.slice(1),env:process.env.BOT_API_TEST_VALUE}));console.error("stderr-marker");process.exit(29)',
      "--",
      ...passthroughArgs,
    ],
    {
      cwd: fixtureCwd,
      denoDir: denoDirFixture,
      binaryOverride: process.execPath,
      extraEnv: { BOT_API_TEST_VALUE: "inherited" },
    },
  );
  assert.equal(cliResult.code, 29, cliResult.stdout + cliResult.stderr);
  assert.deepEqual(JSON.parse(cliResult.stdout), {
    args: passthroughArgs,
    env: "inherited",
  });
  assert.equal(cliResult.stderr.trim(), "stderr-marker");

  // 2. Built API with fixture server and minimal documented Deno API permissions.
  if (process.platform !== "win32") {
    const fixtureBinary = join(root, "fixture-bot-api");
    await writePosixFixtureBinary(fixtureBinary, fixtureServer);
    const apiPort = await unusedPort();
    const builtApiScript = join(fixtureCwd, "built-api.ts");
    await writeFile(
      builtApiScript,
      [
        `import { startBotApiServer } from ${JSON.stringify(modJsUrl)};`,
        `const server = startBotApiServer({`,
        `  apiId: 123,`,
        `  apiHash: "test",`,
        `  port: ${apiPort},`,
        `  readyTimeoutMs: 5000,`,
        `  stopTimeoutMs: 200,`,
        `});`,
        `try {`,
        `  await server.ready();`,
        `  if (!server.pid || server.pid <= 0) throw new Error("Missing server pid");`,
        `  console.log("built-api-ok");`,
        `} finally {`,
        `  await server.stop();`,
        `}`,
        "",
      ].join("\n"),
    );
    const builtApiResult = await runDeno(
      [
        "run",
        "--no-prompt",
        "--allow-read",
        "--allow-env",
        "--allow-run",
        `--allow-net=127.0.0.1:${apiPort}`,
        builtApiScript,
      ],
      {
        cwd: fixtureCwd,
        denoDir: denoDirFixture,
        binaryOverride: fixtureBinary,
      },
    );
    assert.equal(
      builtApiResult.code,
      0,
      builtApiResult.stdout + builtApiResult.stderr,
    );
    assert.equal(builtApiResult.stdout.trim(), "built-api-ok");

    // Confirm missing --allow-net fails immediately with a permission error
    // rather than retrying until the readiness timeout expires.
    const apiNoNetPort = await unusedPort();
    const builtApiNoNetScript = join(fixtureCwd, "built-api-no-net.ts");
    await writeFile(
      builtApiNoNetScript,
      [
        `import { startBotApiServer } from ${JSON.stringify(modJsUrl)};`,
        `const server = startBotApiServer({`,
        `  apiId: 123,`,
        `  apiHash: "test",`,
        `  port: ${apiNoNetPort},`,
        `  readyTimeoutMs: 5000,`,
        `  stopTimeoutMs: 200,`,
        `});`,
        `try {`,
        `  await server.ready();`,
        `} finally {`,
        `  await server.stop();`,
        `}`,
        "",
      ].join("\n"),
    );
    const noNetStarted = performance.now();
    const builtApiNoNet = await runDeno(
      [
        "run",
        "--no-prompt",
        "--allow-read",
        "--allow-env",
        "--allow-run",
        builtApiNoNetScript,
      ],
      {
        cwd: fixtureCwd,
        denoDir: denoDirFixture,
        binaryOverride: fixtureBinary,
      },
    );
    const noNetElapsed = performance.now() - noNetStarted;
    assert.notEqual(
      builtApiNoNet.code,
      0,
      "API readiness must not succeed without --allow-net",
    );
    assert.ok(
      noNetElapsed < 3_500,
      `Expected immediate permission failure instead of waiting for timeout (${noNetElapsed}ms)`,
    );
    assert.match(
      builtApiNoNet.stderr,
      /Requires net access|--allow-net|NotCapable|PermissionDenied/i,
      builtApiNoNet.stderr,
    );
    assert.doesNotMatch(
      builtApiNoNet.stderr,
      /did not respond/i,
      builtApiNoNet.stderr,
    );
  } else {
    // On Windows, spawn(..., { shell: false }) requires a PE executable.
    // Point TELEGRAM_BOT_API_BINARY at node.exe to verify the public built
    // entrypoint wires env override, spawn, exit handling, and stop() cleanup.
    const apiPort = await unusedPort();
    const builtApiExitScript = join(fixtureCwd, "built-api-exit.ts");
    await writeFile(
      builtApiExitScript,
      [
        `import { startBotApiServer } from ${JSON.stringify(modJsUrl)};`,
        `const server = startBotApiServer({`,
        `  apiId: 123,`,
        `  apiHash: "test",`,
        `  port: ${apiPort},`,
        `  readyTimeoutMs: 5000,`,
        `  stopTimeoutMs: 200,`,
        `});`,
        `try {`,
        `  let failed = false;`,
        `  try {`,
        `    await server.ready();`,
        `  } catch (error) {`,
        `    const message = error instanceof Error ? error.message : String(error);`,
        `    if (!/exited with code \\d+/.test(message)) throw error;`,
        `    failed = true;`,
        `  }`,
        `  if (!failed) throw new Error("Expected ready() to reject on early exit");`,
        `  console.log("built-api-win32-exit-ok");`,
        `} finally {`,
        `  await server.stop();`,
        `}`,
        "",
      ].join("\n"),
    );
    const builtApiExit = await runDeno(
      [
        "run",
        "--no-prompt",
        "--allow-read",
        "--allow-env",
        "--allow-run",
        `--allow-net=127.0.0.1:${apiPort}`,
        builtApiExitScript,
      ],
      {
        cwd: fixtureCwd,
        denoDir: denoDirFixture,
        binaryOverride: process.execPath,
      },
    );
    assert.equal(
      builtApiExit.code,
      0,
      builtApiExit.stdout + builtApiExit.stderr,
    );
    assert.equal(builtApiExit.stdout.trim(), "built-api-win32-exit-ok");
  }

  // 2b. Built CLI process-group graceful shutdown under Deno (Unix):
  //     must relay one signal to the isolated server, wait for graceful exit,
  //     and return the child's exact exit code 0 (not 130/143).
  if (process.platform !== "win32") {
    const upstreamSignals = resolve(
      "packages/launcher/fixtures/upstream_signals.ts",
    );
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) env[key] = value;
      }
      env.DENO_DIR = denoDirFixture;
      env.TELEGRAM_BOT_API_BINARY = process.execPath;
      const launcher = spawn(
        "deno",
        [
          "run",
          "--no-prompt",
          "--allow-read",
          "--allow-env",
          "--allow-run",
          cliJs,
          upstreamSignals,
        ],
        {
          cwd: fixtureCwd,
          env,
          stdio: ["ignore", "pipe", "inherit"],
          detached: true,
        },
      );
      const statusPromise = childStatus(launcher);
      const output = lineReader(launcher.stdout);
      let serverPid: number | undefined;
      try {
        serverPid = Number((await output.next()).replace("ready ", ""));
        assert.ok(serverPid > 0, `Expected server PID, got ${serverPid}`);
        assert.notEqual(
          await processGroup(serverPid),
          launcher.pid,
          "Server should run in its own process group",
        );
        const signaledAt = performance.now();
        assert.ok(launcher.pid);
        process.kill(-launcher.pid, signal);
        assert.equal(await output.next(), `graceful ${signal}`);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const exitStatus = await Promise.race([
          statusPromise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Deno CLI still running after ${signal}`)),
              5_000,
            );
          }),
        ]).finally(() => clearTimeout(timer));
        const waitMs = performance.now() - signaledAt;
        assert.ok(
          waitMs >= 100,
          `Deno CLI exited too early (${waitMs}ms) while child was shutting down`,
        );
        assert.equal(
          exitStatus.signal,
          null,
          `Expected normal exit after ${signal}, got signal ${exitStatus.signal}`,
        );
        assert.equal(
          exitStatus.code,
          0,
          `Expected child exit code 0 after ${signal}, got ${exitStatus.code}`,
        );
      } finally {
        if (launcher.pid !== undefined) killQuietly(-launcher.pid);
        killQuietly(serverPid);
        output.cancel();
        await statusPromise;
      }
    }
  }

  // 3. Real npm:@deerdaily/bot-api resolution via loopback registry with
  //    fresh consumer dir, fresh DENO_DIR, TELEGRAM_BOT_API_BINARY unset,
  //    and documented minimal --no-prompt permission flags.
  const tarballs = join(root, "tarballs");
  await mkdir(tarballs);
  const packages: PackedPackage[] = [];
  const hostTarget = targetById(targetFor(process.platform, process.arch));

  for (const target of TARGETS) {
    const stage = join(root, `pkg-${target.id}`);
    await mkdir(join(stage, "bin"), { recursive: true });
    await copyFile(
      `packages/binaries/${target.id}/package.json`,
      join(stage, "package.json"),
    );
    const binPath = join(stage, "bin", target.binaryName);
    if (target.os === "win32") {
      if (process.platform === "win32") {
        const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
        await copyFile(join(systemRoot, "System32", "hostname.exe"), binPath);
      } else {
        await writeFile(binPath, "stub-win32-binary");
      }
    } else {
      await writePosixFixtureBinary(binPath, fixtureServer);
    }
    const manifest = JSON.parse(
      await readFile(join(stage, "package.json"), "utf8"),
    );
    const info = JSON.parse(
      await command(
        "npm",
        ["pack", "--ignore-scripts", "--json", "--pack-destination", tarballs],
        { cwd: stage },
      ),
    )[manifest.name];
    packages.push({
      name: manifest.name,
      version: manifest.version,
      manifest,
      filename: info.filename,
      integrity: info.integrity,
      shasum: info.shasum,
    });
  }

  const launcherManifest = JSON.parse(
    await readFile("dist/npm-launcher/package.json", "utf8"),
  );
  const launcherInfo = JSON.parse(
    await command(
      "npm",
      ["pack", "--ignore-scripts", "--json", "--pack-destination", tarballs],
      { cwd: resolve("dist/npm-launcher") },
    ),
  )[launcherManifest.name];
  packages.push({
    name: launcherManifest.name,
    version: launcherManifest.version,
    manifest: launcherManifest,
    filename: launcherInfo.filename,
    integrity: launcherInfo.integrity,
    shasum: launcherInfo.shasum,
  });

  const downloaded = new Set<string>();
  const registry = await testRegistry(packages, tarballs, (name) =>
    downloaded.add(name),
  );
  try {
    const consumer = join(root, "consumer");
    const denoDir = join(root, "deno-dir-npm");
    await mkdir(consumer);
    // Deno discovers local .npmrc files relative to a workspace manifest.
    await writeFile(join(consumer, "deno.json"), "{}\n");
    await writeFile(
      join(consumer, ".npmrc"),
      `${PACKAGE_SCOPE}:registry=http://127.0.0.1:${registry.port}/\n`,
    );

    // Documented CLI command with TELEGRAM_BOT_API_BINARY unset and --no-prompt.
    const npmCli = await runDeno(
      [
        "run",
        "--no-prompt",
        "--allow-read",
        "--allow-env",
        "--allow-run",
        `npm:${LAUNCHER_PACKAGE}@${launcherManifest.version}`,
        ...(process.platform === "win32" ? [] : ["--help"]),
      ],
      { cwd: consumer, denoDir },
    );
    assert.equal(npmCli.code, 0, npmCli.stdout + npmCli.stderr);
    if (process.platform === "win32") {
      assert.ok(npmCli.stdout.trim().length > 0, "Expected hostname output");
    } else {
      assert.match(npmCli.stdout, /Telegram Bot API server fixture/);
      assert.match(npmCli.stdout, /--api-id/);
    }
    assert.deepEqual(
      downloaded,
      new Set([LAUNCHER_PACKAGE, hostTarget.packageName]),
      "Deno should download only the launcher and matching platform package",
    );

    // Documented programmatic API via npm: specifier with --no-prompt.
    const npmApiScript = join(consumer, "npm-api.ts");
    if (process.platform === "win32") {
      // On Windows CI (no native Bot API binary), verify npm: import & types.
      await writeFile(
        npmApiScript,
        [
          `import { startBotApiServer } from "npm:${LAUNCHER_PACKAGE}@${launcherManifest.version}";`,
          `if (typeof startBotApiServer !== "function") throw new Error("Expected startBotApiServer");`,
          `console.log("npm-api-import-ok");`,
          "",
        ].join("\n"),
      );
      const npmApi = await runDeno(
        [
          "run",
          "--no-prompt",
          "--allow-read",
          "--allow-env",
          "--allow-run",
          "--allow-net=127.0.0.1",
          npmApiScript,
        ],
        { cwd: consumer, denoDir },
      );
      assert.equal(npmApi.code, 0, npmApi.stdout + npmApi.stderr);
      assert.equal(npmApi.stdout.trim(), "npm-api-import-ok");
    } else {
      const npmApiPort = await unusedPort();
      await writeFile(
        npmApiScript,
        [
          `import { startBotApiServer } from "npm:${LAUNCHER_PACKAGE}@${launcherManifest.version}";`,
          `const server = startBotApiServer({`,
          `  apiId: 123,`,
          `  apiHash: "test",`,
          `  port: ${npmApiPort},`,
          `  readyTimeoutMs: 5000,`,
          `  stopTimeoutMs: 200,`,
          `});`,
          `try {`,
          `  await server.ready();`,
          `  if (!server.pid || server.pid <= 0) throw new Error("Missing server pid");`,
          `  console.log("npm-api-ok");`,
          `} finally {`,
          `  await server.stop();`,
          `}`,
          "",
        ].join("\n"),
      );
      const npmApi = await runDeno(
        [
          "run",
          "--no-prompt",
          "--allow-read",
          "--allow-env",
          "--allow-run",
          `--allow-net=127.0.0.1:${npmApiPort}`,
          npmApiScript,
        ],
        { cwd: consumer, denoDir },
      );
      assert.equal(npmApi.code, 0, npmApi.stdout + npmApi.stderr);
      assert.equal(npmApi.stdout.trim(), "npm-api-ok");
    }

    console.log(
      `Validated Deno CLI, programmatic API, minimal --no-prompt permissions, and npm: package resolution for ${hostTarget.id}`,
    );
  } finally {
    await registry.shutdown();
  }
} finally {
  await rm(root, { recursive: true, force: true }).catch((error) =>
    console.warn(`Could not remove ${root}: ${error}`),
  );
}
