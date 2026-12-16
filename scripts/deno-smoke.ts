import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { isMain } from "./command.ts";
import {
  type PackedPackage,
  readPackedPackages,
  readSourceLauncherManifest,
  readUpstreamPin,
} from "./manifests.ts";
import { configureDenoTestRegistry, testRegistry } from "./registry.ts";
import { PACKAGES_DIR } from "./release.ts";
import {
  assertHostTarget,
  LAUNCHER_PACKAGE,
  type TargetInfo,
} from "./targets.ts";
import { listening, runDeno, unusedPort } from "./test-helpers.ts";

export const DENO_BASE_ARGS = [
  "run",
  "--no-prompt",
  "--allow-read",
  "--allow-env",
  "--allow-run",
] as const;

export const DENO_API_CONSUMER = `
const [specifier, portText, dir, mode] = Deno.args;
const port = Number(portText);
const { startBotApiServer } = await import(specifier);
const server = startBotApiServer({
  apiId: 1,
  apiHash: "0".repeat(32),
  port,
  local: true,
  dir,
  args: mode === "exit-early" ? ["--exit-early"] : undefined,
  ...(mode === "ready" ? {} : { readyTimeoutMs: 5000, stopTimeoutMs: 200 }),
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
    const response = await fetch(\`http://127.0.0.1:\${port}/\`, {
      signal: AbortSignal.timeout(10_000),
    });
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

export async function verifyDenoNpmPackage(options: {
  packages: PackedPackage[];
  tarballsDir: string;
  launcherVersion: string;
  target: TargetInfo;
  root: string;
  helpPattern?: RegExp;
}): Promise<void> {
  const downloaded = new Set<string>();
  const registry = await testRegistry(
    options.packages,
    options.tarballsDir,
    (name) => downloaded.add(name),
  );
  try {
    const consumer = join(options.root, "consumer");
    const denoDir = join(options.root, "deno-dir-npm");
    const dataDir = join(options.root, "data");
    await configureDenoTestRegistry(registry, consumer);
    await mkdir(dataDir, { recursive: true });
    const npmSpecifier = `npm:${LAUNCHER_PACKAGE}@${options.launcherVersion}`;
    const expectedPackages = new Set([
      LAUNCHER_PACKAGE,
      options.target.packageName,
    ]);

    // 1. CLI via npm: specifier with TELEGRAM_BOT_API_BINARY unset and --no-prompt.
    const helpResult = await runDeno(
      [...DENO_BASE_ARGS, npmSpecifier, "--help"],
      { cwd: consumer, denoDir },
    );
    const helpOutput = helpResult.stdout + helpResult.stderr;
    assert.equal(helpResult.code, 0, helpOutput);
    assert.match(helpOutput, options.helpPattern ?? /Telegram Bot API server/);
    assert.match(helpOutput, /--api-id/);
    assert.deepEqual(
      downloaded,
      expectedPackages,
      "Deno should download only the launcher and matching platform package",
    );

    // 2. Programmatic API via npm: specifier with minimal --allow-net and listener release check.
    const consumerScript = join(consumer, "smoke-api.ts");
    await writeFile(consumerScript, DENO_API_CONSUMER);
    const port = await unusedPort();
    const apiResult = await runDeno(
      [
        ...DENO_BASE_ARGS,
        `--allow-net=127.0.0.1:${port}`,
        consumerScript,
        npmSpecifier,
        String(port),
        dataDir,
        "ready",
      ],
      { cwd: consumer, denoDir },
    );
    assert.equal(apiResult.code, 0, apiResult.stdout + apiResult.stderr);
    assert.equal(apiResult.stdout.trim(), "api-ready-ok");
    assert.equal(
      await listening(port),
      false,
      "Server did not release its listener after stop()",
    );
    assert.deepEqual(
      downloaded,
      expectedPackages,
      "Deno API run should not download extra platform packages",
    );
  } finally {
    await registry.shutdown();
  }
}

async function main(): Promise<void> {
  if (process.env.CI !== "true") {
    throw new Error("Native smoke tests are CI-only");
  }
  const target = assertHostTarget();
  const pin = await readUpstreamPin("upstream.json");
  const launcher = await readSourceLauncherManifest(
    "packages/launcher/package.json",
  );
  const packages = await readPackedPackages("dist/packages.json");

  const root = await mkdtemp(join(tmpdir(), "bot-api-deno-smoke-"));
  try {
    await verifyDenoNpmPackage({
      packages,
      tarballsDir: PACKAGES_DIR,
      launcherVersion: launcher.version,
      target,
      root,
    });
    console.log(`Deno smoke passed: ${target.id}, binary ${pin.version}`);
  } finally {
    await rm(root, { recursive: true, force: true }).catch((error) =>
      console.warn(`Could not remove ${root}: ${error}`),
    );
  }
}

if (isMain(import.meta)) await main();
