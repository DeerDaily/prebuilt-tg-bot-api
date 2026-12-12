import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import type { PackedPackage } from "./assemble.ts";
import { runCommand } from "./command.ts";
import { installFromTestRegistry, testRegistry } from "./registry.ts";
import { PACKAGES_DIR } from "./release.ts";
import { LAUNCHER_PACKAGE, targetById } from "./targets.ts";

const target = targetById(process.env.BOT_API_TEST_TARGET ?? "");
assert.equal(
  target.os,
  "linux",
  `Alpine smoke requires a linux target, got ${target.id}`,
);
const launcher = JSON.parse(
  await readFile("packages/launcher/package.json", "utf8"),
) as { version: string };
const packages = JSON.parse(
  await readFile("dist/packages.json", "utf8"),
) as PackedPackage[];
const root = await mkdtemp(join(tmpdir(), "bot-api-alpine-smoke-"));
try {
  const downloaded = new Set<string>();
  const registry = await testRegistry(packages, PACKAGES_DIR, (name) =>
    downloaded.add(name),
  );
  try {
    const consumer = join(root, "consumer");
    await installFromTestRegistry(registry, {
      directory: consumer,
      packageSpec: `${LAUNCHER_PACKAGE}@${launcher.version}`,
      cacheDir: join(root, "npm-cache"),
    });
    assert.deepEqual(
      downloaded,
      new Set([LAUNCHER_PACKAGE, target.packageName]),
    );
    const launcherDir = join(consumer, "node_modules", LAUNCHER_PACKAGE);
    const expectedBinary = join(
      consumer,
      "node_modules",
      target.packageName,
      "bin",
      target.binaryName,
    );
    assert.ok(
      existsSync(expectedBinary),
      `Expected installed platform binary at ${expectedBinary}`,
    );
    const cleanEnv = { TELEGRAM_BOT_API_BINARY: undefined };
    const importCheck = await runCommand(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const mod = await import(${JSON.stringify(LAUNCHER_PACKAGE)}); if (Object.keys(mod).join(",") !== "startBotApiServer" || typeof mod.startBotApiServer !== "function") process.exit(1);`,
      ],
      { cwd: consumer, env: cleanEnv },
    );
    assert.equal(importCheck.code, 0, importCheck.stdout + importCheck.stderr);
    const result = await runCommand(
      process.execPath,
      [join(launcherDir, "cli.js"), "--help"],
      { env: cleanEnv },
    );
    assert.equal(result.code, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /Telegram Bot API server/);
    console.log(`Alpine installed, resolved, and ran ${target.packageName}`);
  } finally {
    await registry.shutdown();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
