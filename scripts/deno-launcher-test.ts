import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { runCommand } from "./command.ts";
import {
  type PackedPackage,
  readBinaryManifest,
  readLauncherManifest,
} from "./manifests.ts";
import { configureDenoTestRegistry, testRegistry } from "./registry.ts";
import { packPackage } from "./release.ts";
import { LAUNCHER_PACKAGE, TARGETS, targetById, targetFor } from "./targets.ts";
import {
  childStatus,
  denoEnv,
  killProcessGroupQuietly,
  killQuietly,
  lineReader,
  listening,
  parseReadyPid,
  processGroup,
  runDeno,
  statusWithin,
  unusedPort,
} from "./test-helpers.ts";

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

async function writeWindowsFixtureBinary(
  binPath: string,
  fixtureSource: string,
): Promise<void> {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  const candidates = [
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  const compiler = candidates.find((candidate) => existsSync(candidate));
  assert.ok(
    compiler,
    `Expected .NET Framework csc.exe at one of: ${candidates.join(", ")}`,
  );
  const compile = await runCommand(compiler, [
    "/nologo",
    "/optimize+",
    "/target:exe",
    `/out:${binPath}`,
    fixtureSource,
  ]);
  assert.equal(
    compile.code,
    0,
    `Failed to compile Windows fixture binary:\n${compile.stdout}${compile.stderr}`,
  );
  assert.ok(
    existsSync(binPath),
    `Expected compiled Windows fixture binary at ${binPath}`,
  );
}

const root = await mkdtemp(join(tmpdir(), "bot-api-deno-ci-"));
try {
  const cliJs = resolve("dist/npm-launcher/cli.js");
  const modJsUrl = pathToFileURL(resolve("dist/npm-launcher/mod.js")).href;
  const fixtureServer = resolve("packages/launcher/fixtures/server.ts");
  const windowsFixtureSource = resolve("packages/launcher/fixtures/server.cs");
  const denoDirFixture = join(root, "deno-dir-fixture");
  const fixtureCwd = join(root, "fixture-cwd");
  await mkdir(fixtureCwd, { recursive: true });
  const fixtureBinary =
    process.platform === "win32"
      ? join(root, "fixture-bot-api.exe")
      : join(root, "fixture-bot-api");
  if (process.platform === "win32") {
    await writeWindowsFixtureBinary(fixtureBinary, windowsFixtureSource);
  } else {
    await writePosixFixtureBinary(fixtureBinary, fixtureServer);
  }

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
      `  const response = await fetch("http://127.0.0.1:${apiPort}/");`,
      `  const body = await response.json();`,
      `  if (response.status !== 404 || body.ok !== false || body.error_code !== 404) {`,
      `    throw new Error("Unexpected readiness response: " + response.status + " " + JSON.stringify(body));`,
      `  }`,
      `} finally {`,
      `  await server.stop();`,
      `}`,
      `try {`,
      `  const conn = await Deno.connect({ hostname: "127.0.0.1", port: ${apiPort} });`,
      `  conn.close();`,
      `  throw new Error("Server still listening immediately after stop()");`,
      `} catch (error) {`,
      `  if (!(error instanceof Deno.errors.ConnectionRefused)) throw error;`,
      `}`,
      `console.log("built-api-ok");`,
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
  assert.equal(
    await listening(apiPort),
    false,
    "Built API fixture did not release its listener after stop()",
  );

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

  // Confirm early child exit rejects ready() cleanly across platforms.
  const apiExitPort = await unusedPort();
  const builtApiExitScript = join(fixtureCwd, "built-api-exit.ts");
  await writeFile(
    builtApiExitScript,
    [
      `import { startBotApiServer } from ${JSON.stringify(modJsUrl)};`,
      `const server = startBotApiServer({`,
      `  apiId: 123,`,
      `  apiHash: "test",`,
      `  port: ${apiExitPort},`,
      `  args: ["--exit-early"],`,
      `  readyTimeoutMs: 5000,`,
      `  stopTimeoutMs: 200,`,
      `});`,
      `try {`,
      `  let failed = false;`,
      `  try {`,
      `    await server.ready();`,
      `  } catch (error) {`,
      `    const message = error instanceof Error ? error.message : String(error);`,
      `    if (!/exited with code 23/.test(message)) throw error;`,
      `    failed = true;`,
      `  }`,
      `  if (!failed) throw new Error("Expected ready() to reject on early exit");`,
      `  console.log("built-api-exit-ok");`,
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
      `--allow-net=127.0.0.1:${apiExitPort}`,
      builtApiExitScript,
    ],
    {
      cwd: fixtureCwd,
      denoDir: denoDirFixture,
      binaryOverride: fixtureBinary,
    },
  );
  assert.equal(builtApiExit.code, 0, builtApiExit.stdout + builtApiExit.stderr);
  assert.equal(builtApiExit.stdout.trim(), "built-api-exit-ok");

  // 2b. Built CLI process-group graceful shutdown under Deno (Unix):
  //     must relay one signal to the isolated server, wait for graceful exit,
  //     and return the child's exact exit code 0 (not 130/143).
  if (process.platform !== "win32") {
    const upstreamSignals = resolve(
      "packages/launcher/fixtures/upstream_signals.ts",
    );
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const env = denoEnv({
        denoDir: denoDirFixture,
        binaryOverride: process.execPath,
      });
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
        serverPid = parseReadyPid(await output.next());
        assert.notEqual(
          await processGroup(serverPid),
          launcher.pid,
          "Server should run in its own process group",
        );
        const signaledAt = performance.now();
        assert.ok(launcher.pid);
        process.kill(-launcher.pid, signal);
        assert.equal(await output.next(), `graceful ${signal}`);
        const exitStatus = await statusWithin(
          statusPromise,
          5_000,
          `Deno CLI still running after ${signal}`,
        );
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
        killProcessGroupQuietly(launcher.pid);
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
        await copyFile(fixtureBinary, binPath);
      } else {
        await writeFile(binPath, "stub-win32-binary");
      }
    } else {
      await writePosixFixtureBinary(binPath, fixtureServer);
    }
    const manifest = await readBinaryManifest(join(stage, "package.json"));
    packages.push(await packPackage(stage, tarballs, manifest));
  }

  const launcherManifest = await readLauncherManifest(
    "dist/npm-launcher/package.json",
  );
  packages.push(
    await packPackage("dist/npm-launcher", tarballs, launcherManifest),
  );

  const downloaded = new Set<string>();
  const registry = await testRegistry(packages, tarballs, (name) =>
    downloaded.add(name),
  );
  try {
    const consumer = join(root, "consumer");
    const denoDir = join(root, "deno-dir-npm");
    await configureDenoTestRegistry(registry, consumer);

    // Documented CLI command with TELEGRAM_BOT_API_BINARY unset and --no-prompt.
    const npmCli = await runDeno(
      [
        "run",
        "--no-prompt",
        "--allow-read",
        "--allow-env",
        "--allow-run",
        `npm:${LAUNCHER_PACKAGE}@${launcherManifest.version}`,
        "--help",
      ],
      { cwd: consumer, denoDir },
    );
    assert.equal(npmCli.code, 0, npmCli.stdout + npmCli.stderr);
    assert.match(npmCli.stdout, /Telegram Bot API server fixture/);
    assert.match(npmCli.stdout, /--api-id/);
    assert.deepEqual(
      downloaded,
      new Set([LAUNCHER_PACKAGE, hostTarget.packageName]),
      "Deno should download only the launcher and matching platform package",
    );

    // Documented programmatic API via npm: specifier with --no-prompt.
    const npmApiScript = join(consumer, "npm-api.ts");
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
        `  const response = await fetch("http://127.0.0.1:${npmApiPort}/");`,
        `  const body = await response.json();`,
        `  if (response.status !== 404 || body.ok !== false || body.error_code !== 404) {`,
        `    throw new Error("Unexpected readiness response: " + response.status + " " + JSON.stringify(body));`,
        `  }`,
        `} finally {`,
        `  await server.stop();`,
        `}`,
        `try {`,
        `  const conn = await Deno.connect({ hostname: "127.0.0.1", port: ${npmApiPort} });`,
        `  conn.close();`,
        `  throw new Error("Server still listening immediately after stop()");`,
        `} catch (error) {`,
        `  if (!(error instanceof Deno.errors.ConnectionRefused)) throw error;`,
        `}`,
        `console.log("npm-api-ok");`,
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
    assert.equal(
      await listening(npmApiPort),
      false,
      "npm: API fixture did not release its listener after stop()",
    );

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
