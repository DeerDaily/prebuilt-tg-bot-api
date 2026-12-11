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
import { LAUNCHER_PACKAGE, PACKAGE_SCOPE, targetById } from "./targets.ts";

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
  const registry = await testRegistry(packages, "dist/packages", (name) =>
    downloaded.add(name),
  );
  try {
    const url = `http://127.0.0.1:${registry.port}/`;
    const consumer = join(root, "consumer");
    const npmrc = join(consumer, ".npmrc");
    await mkdir(consumer);
    await writeFile(
      npmrc,
      `registry=${url}\n${PACKAGE_SCOPE}:registry=${url}\n`,
    );
    await writeFile(
      join(consumer, "package.json"),
      JSON.stringify({ private: true, type: "module" }),
    );
    await command(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        `${LAUNCHER_PACKAGE}@${launcher.version}`,
      ],
      {
        cwd: consumer,
        env: {
          NPM_CONFIG_REGISTRY: url,
          NPM_CONFIG_USERCONFIG: npmrc,
          NPM_CONFIG_CACHE: join(root, "npm-cache"),
        },
      },
    );
    assert.deepEqual(
      downloaded,
      new Set([LAUNCHER_PACKAGE, target.packageName]),
    );
    const launcherDir = join(consumer, "node_modules", LAUNCHER_PACKAGE);
    const resolver = (await import(
      pathToFileURL(join(launcherDir, "src", "binary.js")).href
    )) as {
      resolveBinaryPath(): string;
    };
    assert.equal(
      resolver.resolveBinaryPath(),
      join(
        consumer,
        "node_modules",
        target.packageName,
        "bin",
        target.binaryName,
      ),
    );
    const result = spawnSync(
      process.execPath,
      [join(launcherDir, "cli.js"), "--help"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /Telegram Bot API server/);
    console.log(`Alpine installed, resolved, and ran ${target.packageName}`);
  } finally {
    await registry.shutdown();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
