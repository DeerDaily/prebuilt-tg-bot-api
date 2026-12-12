import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { command } from "./command.ts";
import {
  DENO_API_CONSUMER,
  DENO_BASE_ARGS,
  verifyDenoNpmPackage,
} from "./deno-smoke.ts";
import {
  type PackedPackage,
  readBuiltLauncherManifest,
  readUpstreamPin,
  writeBinaryManifest,
} from "./manifests.ts";
import { packPackage } from "./release.ts";
import { TARGETS, targetFor } from "./targets.ts";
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
  await command(compiler, [
    "/nologo",
    "/optimize+",
    "/target:exe",
    `/out:${binPath}`,
    fixtureSource,
  ]);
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
  const consumerScript = join(fixtureCwd, "run-api.ts");
  await writeFile(consumerScript, DENO_API_CONSUMER);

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
  await assertCliPassthrough("deno", [...DENO_BASE_ARGS, cliJs], {
    cwd: fixtureCwd,
    env: { DENO_DIR: denoDirFixture },
  });

  // 2. Fixture-only API failure paths: missing --allow-net immediate failure and early exit.
  const noNetPort = await unusedPort();
  const noNetStarted = performance.now();
  const noNet = await runDeno(
    [
      ...DENO_BASE_ARGS,
      consumerScript,
      modJsUrl,
      String(noNetPort),
      fixtureCwd,
      "no-net",
    ],
    {
      cwd: fixtureCwd,
      denoDir: denoDirFixture,
      binaryOverride: fixtureBinary,
    },
  );
  const noNetElapsed = performance.now() - noNetStarted;
  assert.equal(noNet.code, 0, noNet.stdout + noNet.stderr);
  assert.equal(noNet.stdout.trim(), "no-net-ok");
  assert.ok(
    noNetElapsed < 3_500,
    `Expected immediate permission failure instead of waiting for timeout (${noNetElapsed}ms)`,
  );

  const exitPort = await unusedPort();
  const exitEarly = await runDeno(
    [
      ...DENO_BASE_ARGS,
      `--allow-net=127.0.0.1:${exitPort}`,
      consumerScript,
      modJsUrl,
      String(exitPort),
      fixtureCwd,
      "exit-early",
    ],
    {
      cwd: fixtureCwd,
      denoDir: denoDirFixture,
      binaryOverride: fixtureBinary,
    },
  );
  assert.equal(exitEarly.code, 0, exitEarly.stdout + exitEarly.stderr);
  assert.equal(exitEarly.stdout.trim(), "exit-early-ok");

  // 3. Built CLI process-group graceful shutdown under Deno (Unix).
  if (process.platform !== "win32") {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      await assertCliGroupSignal("deno", [...DENO_BASE_ARGS, cliJs], signal, {
        cwd: fixtureCwd,
        env: { DENO_DIR: denoDirFixture },
      });
    }
  }

  // 4. Real npm:@deerdaily/bot-api CLI + programmatic API readiness via loopback registry.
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

  await verifyDenoNpmPackage({
    packages,
    tarballsDir: tarballs,
    launcherVersion: launcherManifest.version,
    target: hostTarget,
    root,
    helpPattern: /Telegram Bot API server fixture/,
  });

  console.log(
    `Validated Deno CLI, programmatic API, minimal --no-prompt permissions, and npm: package resolution for ${hostTarget.id}`,
  );
} finally {
  await rm(root, { recursive: true, force: true }).catch((error) =>
    console.warn(`Could not remove ${root}: ${error}`),
  );
}
