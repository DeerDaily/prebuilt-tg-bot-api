import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { runCommand } from "./command.ts";
import {
  type PackedPackage,
  readBuiltLauncherManifest,
  readUpstreamPin,
  writeBinaryManifest,
} from "./manifests.ts";
import { configureDenoTestRegistry, testRegistry } from "./registry.ts";
import { packPackage } from "./release.ts";
import { LAUNCHER_PACKAGE, TARGETS, targetFor } from "./targets.ts";
import {
  assertCliGroupSignal,
  assertCliPassthrough,
  runDeno,
  unusedPort,
  writePosixFixtureBinary,
} from "./test-helpers.ts";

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

const denoApiConsumer = `
const [specifier, portText, mode] = Deno.args;
const port = Number(portText);
const { startBotApiServer } = await import(specifier);
const server = startBotApiServer({
  apiId: 123,
  apiHash: "test",
  port,
  args: mode === "exit-early" ? ["--exit-early"] : undefined,
  readyTimeoutMs: 5000,
  stopTimeoutMs: 200,
});
try {
  if (mode === "exit-early") {
    let rejected = false;
    try {
      await server.ready();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/exited with code 23\\b/.test(message)) throw error;
      rejected = true;
    }
    if (!rejected) throw new Error("Expected ready() to reject on early exit");
    console.log("exit-early-ok");
  } else if (mode === "no-net") {
    let denied = false;
    try {
      await server.ready();
    } catch (error) {
      const text = error instanceof Error ? \`\${error.name}: \${error.message}\` : String(error);
      if (!/Requires net access|--allow-net|NotCapable|PermissionDenied/i.test(text) || /did not respond/i.test(text)) {
        throw error;
      }
      denied = true;
    }
    if (!denied) throw new Error("Expected ready() to fail with a net permission error");
    console.log("no-net-ok");
  } else {
    await server.ready();
    if (!server.pid || server.pid <= 0) throw new Error("Missing server pid");
    const response = await fetch(\`http://127.0.0.1:\${port}/\`);
    const body = await response.json();
    if (response.status !== 404 || body.ok !== false || body.error_code !== 404) {
      throw new Error("Unexpected readiness response: " + response.status + " " + JSON.stringify(body));
    }
  }
} finally {
  await server.stop();
}
if (mode === "ready") {
  try {
    const conn = await Deno.connect({ hostname: "127.0.0.1", port });
    conn.close();
    throw new Error("Server still listening immediately after stop()");
  } catch (error) {
    if (!(error instanceof Deno.errors.ConnectionRefused)) throw error;
  }
  console.log("api-ready-ok");
}
`;

const root = await mkdtemp(join(tmpdir(), "bot-api-deno-ci-"));
try {
  const cliJs = resolve("dist/npm-launcher/cli.js");
  const modJsUrl = pathToFileURL(resolve("dist/npm-launcher/mod.js")).href;
  const fixtureServer = resolve("packages/launcher/fixtures/server.ts");
  const windowsFixtureSource = resolve("packages/launcher/fixtures/server.cs");
  const denoDirFixture = join(root, "deno-dir-fixture");
  const fixtureCwd = join(root, "fixture-cwd");
  await mkdir(fixtureCwd, { recursive: true });
  const consumerScript = join(fixtureCwd, "run-api.ts");
  await writeFile(consumerScript, denoApiConsumer);

  const fixtureBinary =
    process.platform === "win32"
      ? join(root, "fixture-bot-api.exe")
      : join(root, "fixture-bot-api");
  if (process.platform === "win32") {
    await writeWindowsFixtureBinary(fixtureBinary, windowsFixtureSource);
  } else {
    await writePosixFixtureBinary(fixtureBinary, fixtureServer);
  }

  const baseDenoArgs = [
    "run",
    "--no-prompt",
    "--allow-read",
    "--allow-env",
    "--allow-run",
  ];

  // 1. Built CLI with minimal documented Deno CLI permissions (no --allow-net).
  await assertCliPassthrough("deno", [...baseDenoArgs, cliJs], {
    cwd: fixtureCwd,
    env: { DENO_DIR: denoDirFixture },
  });

  // 2. Built API: ready + listener release, missing --allow-net immediate failure, and early exit.
  const apiPort = await unusedPort();
  const builtApiResult = await runDeno(
    [
      ...baseDenoArgs,
      `--allow-net=127.0.0.1:${apiPort}`,
      consumerScript,
      modJsUrl,
      String(apiPort),
      "ready",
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
  assert.equal(builtApiResult.stdout.trim(), "api-ready-ok");

  const apiNoNetPort = await unusedPort();
  const noNetStarted = performance.now();
  const builtApiNoNet = await runDeno(
    [...baseDenoArgs, consumerScript, modJsUrl, String(apiNoNetPort), "no-net"],
    {
      cwd: fixtureCwd,
      denoDir: denoDirFixture,
      binaryOverride: fixtureBinary,
    },
  );
  const noNetElapsed = performance.now() - noNetStarted;
  assert.equal(
    builtApiNoNet.code,
    0,
    builtApiNoNet.stdout + builtApiNoNet.stderr,
  );
  assert.equal(builtApiNoNet.stdout.trim(), "no-net-ok");
  assert.ok(
    noNetElapsed < 3_500,
    `Expected immediate permission failure instead of waiting for timeout (${noNetElapsed}ms)`,
  );

  const apiExitPort = await unusedPort();
  const builtApiExit = await runDeno(
    [
      ...baseDenoArgs,
      `--allow-net=127.0.0.1:${apiExitPort}`,
      consumerScript,
      modJsUrl,
      String(apiExitPort),
      "exit-early",
    ],
    {
      cwd: fixtureCwd,
      denoDir: denoDirFixture,
      binaryOverride: fixtureBinary,
    },
  );
  assert.equal(builtApiExit.code, 0, builtApiExit.stdout + builtApiExit.stderr);
  assert.equal(builtApiExit.stdout.trim(), "exit-early-ok");

  // 2b. Built CLI process-group graceful shutdown under Deno (Unix).
  if (process.platform !== "win32") {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      await assertCliGroupSignal("deno", [...baseDenoArgs, cliJs], signal, {
        cwd: fixtureCwd,
        env: { DENO_DIR: denoDirFixture },
      });
    }
  }

  // 3. Real npm:@deerdaily/bot-api resolution via loopback registry with
  //    fresh consumer dir, fresh DENO_DIR, TELEGRAM_BOT_API_BINARY unset,
  //    and documented minimal --no-prompt permission flags.
  const pin = await readUpstreamPin("upstream.json");
  const tarballs = join(root, "tarballs");
  await mkdir(tarballs);
  const packages: PackedPackage[] = [];
  const hostTarget = targetFor(process.platform, process.arch);

  for (const target of TARGETS) {
    const stage = join(root, `pkg-${target.id}`);
    await mkdir(join(stage, "bin"), { recursive: true });
    await writeBinaryManifest(stage, target, pin.version);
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
    packages.push(await packPackage(stage, tarballs));
  }

  const launcherManifest = await readBuiltLauncherManifest(
    "dist/npm-launcher/package.json",
  );
  packages.push(await packPackage("dist/npm-launcher", tarballs));

  const downloaded = new Set<string>();
  const registry = await testRegistry(packages, tarballs, (name) =>
    downloaded.add(name),
  );
  try {
    const consumer = join(root, "consumer");
    const denoDir = join(root, "deno-dir-npm");
    await configureDenoTestRegistry(registry, consumer);
    const npmSpecifier = `npm:${LAUNCHER_PACKAGE}@${launcherManifest.version}`;

    const npmCli = await runDeno([...baseDenoArgs, npmSpecifier, "--help"], {
      cwd: consumer,
      denoDir,
    });
    assert.equal(npmCli.code, 0, npmCli.stdout + npmCli.stderr);
    assert.match(npmCli.stdout, /Telegram Bot API server fixture/);
    assert.match(npmCli.stdout, /--api-id/);
    assert.deepEqual(
      downloaded,
      new Set([LAUNCHER_PACKAGE, hostTarget.packageName]),
      "Deno should download only the launcher and matching platform package",
    );

    const npmConsumerScript = join(consumer, "run-api.ts");
    await writeFile(npmConsumerScript, denoApiConsumer);
    const npmApiPort = await unusedPort();
    const npmApi = await runDeno(
      [
        ...baseDenoArgs,
        `--allow-net=127.0.0.1:${npmApiPort}`,
        npmConsumerScript,
        npmSpecifier,
        String(npmApiPort),
        "ready",
      ],
      { cwd: consumer, denoDir },
    );
    assert.equal(npmApi.code, 0, npmApi.stdout + npmApi.stderr);
    assert.equal(npmApi.stdout.trim(), "api-ready-ok");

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
