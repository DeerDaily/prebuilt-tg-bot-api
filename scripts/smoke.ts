import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import process from "node:process";
import { type CommandOptions, command, runCommand } from "./command.ts";
import {
  readLauncherManifest,
  readPackedPackages,
  readUpstreamPin,
} from "./manifests.ts";
import { installFromTestRegistry, testRegistry } from "./registry.ts";
import { LAUNCHER_PACKAGE, targetById } from "./targets.ts";

async function help(
  program: string,
  args: string[],
  options: CommandOptions = {},
): Promise<void> {
  const result = await runCommand(program, args, options);
  const output = result.stdout + result.stderr;
  assert.equal(result.code, 0, output);
  // Upstream uses LOG(PLAIN), which writes its help to stderr on some platforms.
  assert.match(output, /Telegram Bot API server/);
  assert.match(output, /--api-id/);
}

if (process.env.CI !== "true") {
  throw new Error("Native smoke tests are CI-only");
}
const targetEnv = process.env.BOT_API_TEST_TARGET;
assert.ok(targetEnv, "BOT_API_TEST_TARGET must be set");
const target = targetById(targetEnv);
const pin = await readUpstreamPin("upstream.json");
const launcher = await readLauncherManifest("packages/launcher/package.json");
const packages = await readPackedPackages("dist/packages.json");
const registry = await testRegistry(packages);
const directory = resolve(`dist/smoke-${target.id}`);
try {
  const { env } = await installFromTestRegistry(registry, {
    directory,
    packageSpec: `${LAUNCHER_PACKAGE}@${launcher.version}`,
    cacheDir: join(directory, "npm-cache"),
  });
  const installed = join(directory, "node_modules", LAUNCHER_PACKAGE, "cli.js");
  await help(process.execPath, [installed, "--help"], { env });
  // Serve HTTP from the real binary; TELEGRAM_API_* secrets, when present,
  // are inherited and add a credentialed request.
  const binary = resolve(
    `packages/binaries/${target.id}/bin/${target.binaryName}`,
  );
  console.log(
    await command(process.execPath, ["scripts/http-smoke.ts"], {
      env: { TELEGRAM_BOT_API_BINARY: binary },
    }),
  );
  console.log(`Smoke passed: ${target.id}, binary ${pin.version}`);
} finally {
  await registry.shutdown();
}
