import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import type { PackedPackage } from "./assemble.ts";
import { command } from "./command.ts";
import { testRegistry } from "./registry.ts";

const target = process.env.BOT_API_TEST_TARGET ?? "";
assert.match(target, /^linux-(?:x64|arm64)$/);
const launcher = JSON.parse(
  await readFile("packages/launcher/package.json", "utf8"),
) as { version: string };
const packages = JSON.parse(
  await readFile("dist/packages.json", "utf8"),
) as PackedPackage[];
const root = await mkdtemp(join(tmpdir(), "bot-api-alpine-smoke-"));
try {
  const downloaded = new Set<string>();
  const registry = await testRegistry(
    packages,
    "dist/packages",
    (name) => downloaded.add(name),
  );
  try {
    const url = `http://127.0.0.1:${registry.port}/`;
    const consumer = join(root, "consumer");
    const npmrc = join(consumer, ".npmrc");
    await mkdir(consumer);
    await writeFile(npmrc, `registry=${url}\n@deerdaily:registry=${url}\n`);
    await writeFile(
      join(consumer, "package.json"),
      JSON.stringify({ private: true, type: "module" }),
    );
    await command("npm", [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `@deerdaily/bot-api@${launcher.version}`,
    ], {
      cwd: consumer,
      env: {
        NPM_CONFIG_REGISTRY: url,
        NPM_CONFIG_USERCONFIG: npmrc,
        NPM_CONFIG_CACHE: join(root, "npm-cache"),
      },
    });
    assert.deepEqual(
      downloaded,
      new Set([
        "@deerdaily/bot-api",
        "@deerdaily/bot-api-binaries",
        `@deerdaily/bot-api-${target}`,
      ]),
    );
    const directory = join(consumer, "node_modules", "@deerdaily");
    const resolver = await import(
      pathToFileURL(join(directory, "bot-api-binaries", "index.js")).href
    ) as {
      targetFor(platform: string, arch: string): string;
      resolveBinaryPath(): string;
    };
    assert.equal(resolver.targetFor(process.platform, process.arch), target);
    assert.equal(
      resolver.resolveBinaryPath(),
      join(directory, `bot-api-${target}`, "bin", "telegram-bot-api"),
    );
    const result = spawnSync(process.execPath, [
      join(directory, "bot-api", "cli.js"),
      "--help",
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /Telegram Bot API server/);
    console.log(
      `Alpine installed, resolved, and ran @deerdaily/bot-api-${target}`,
    );
  } finally {
    await registry.shutdown();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
