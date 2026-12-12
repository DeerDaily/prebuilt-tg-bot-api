import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { type CommandOptions, command, runCommand } from "./command.ts";
import {
  readPackedPackages,
  readSourceLauncherManifest,
  readUpstreamPin,
} from "./manifests.ts";
import { installFromTestRegistry, testRegistry } from "./registry.ts";
import { PACKAGES_DIR } from "./release.ts";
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
const launcher = await readSourceLauncherManifest(
  "packages/launcher/package.json",
);
const packages = await readPackedPackages("dist/packages.json");
const downloaded = new Set<string>();
const registry = await testRegistry(packages, PACKAGES_DIR, (name) =>
  downloaded.add(name),
);
const root = await mkdtemp(join(tmpdir(), `bot-api-smoke-${target.id}-`));
try {
  const directory = join(root, "consumer");
  const { env } = await installFromTestRegistry(registry, {
    directory,
    packageSpec: `${LAUNCHER_PACKAGE}@${launcher.version}`,
    cacheDir: join(root, "npm-cache"),
  });
  assert.deepEqual(
    downloaded,
    new Set([LAUNCHER_PACKAGE, target.packageName]),
    "npm should download only the launcher and matching platform package",
  );
  const installed = join(directory, "node_modules", LAUNCHER_PACKAGE, "cli.js");
  await help(process.execPath, [installed, "--help"], {
    env: { ...env, TELEGRAM_BOT_API_BINARY: undefined },
  });
  // Serve HTTP from the installed package without TELEGRAM_BOT_API_BINARY;
  // TELEGRAM_API_* secrets, when present, are inherited and add a credentialed request.
  const httpSmokeUrl = pathToFileURL(resolve("scripts/http-smoke.ts")).href;
  const smokeScript = join(directory, "smoke-http.mjs");
  await writeFile(
    smokeScript,
    [
      `import { startBotApiServer } from ${JSON.stringify(LAUNCHER_PACKAGE)};`,
      `import { httpSmoke } from ${JSON.stringify(httpSmokeUrl)};`,
      "await httpSmoke(startBotApiServer);",
      "",
    ].join("\n"),
  );
  console.log(
    await command(process.execPath, [smokeScript], {
      cwd: directory,
      env: { TELEGRAM_BOT_API_BINARY: undefined },
    }),
  );
  console.log(`Smoke passed: ${target.id}, binary ${pin.version}`);
} finally {
  try {
    await registry.shutdown();
  } finally {
    await rm(root, { recursive: true, force: true }).catch((error) =>
      console.warn(`Could not remove ${root}: ${error}`),
    );
  }
}
