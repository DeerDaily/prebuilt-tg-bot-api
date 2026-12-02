import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { detectLibc, targetFor } from "../packages/binaries/meta/index.js";
import type { PackedPackage } from "./assemble.ts";
import { command } from "./command.ts";
import { testRegistry } from "./registry.ts";
import { targets } from "./targets.ts";

// Validate the npm launcher's dependency graph and optional-dependency
// platform filtering before registry setup, using JS-only package fixtures.
// Native payloads are independently tested by build-binaries.
await command(process.execPath, ["scripts/build-npm.mjs"]);

const temporary = await mkdtemp(join(tmpdir(), "bot-api-package-check-"));
const tarballs = join(temporary, "tarballs");
await mkdir(tarballs);
try {
  const packages: PackedPackage[] = [];
  for (const target of [...targets, "meta"]) {
    const stage = join(temporary, target);
    await mkdir(stage);
    for (
      const file of target === "meta"
        ? ["package.json", "index.js", "index.d.ts", "LICENSE"]
        : ["package.json", "index.js", "index.d.ts"]
    ) {
      await copyFile(
        `packages/binaries/${target}/${file}`,
        join(stage, file),
      );
    }
    const manifest = JSON.parse(
      await readFile(join(stage, "package.json"), "utf8"),
    );
    const [info] = JSON.parse(
      await command("npm", [
        "pack",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        tarballs,
      ], { cwd: stage }),
    );
    packages.push({
      name: manifest.name,
      version: manifest.version,
      manifest,
      filename: info.filename,
      integrity: info.integrity,
    });
  }
  const launcherManifest = JSON.parse(
    await readFile("dist/npm-launcher/package.json", "utf8"),
  );
  assert.equal(
    launcherManifest.private,
    undefined,
    "Built npm launcher manifest must not be marked private",
  );
  const [launcherInfo] = JSON.parse(
    await command("npm", [
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      tarballs,
    ], { cwd: resolve("dist/npm-launcher") }),
  );
  packages.push({
    name: launcherManifest.name,
    version: launcherManifest.version,
    manifest: launcherManifest,
    filename: launcherInfo.filename,
    integrity: launcherInfo.integrity,
  });

  const downloaded = new Set<string>();
  const registry = await testRegistry(
    packages,
    tarballs,
    (name) => downloaded.add(name),
  );
  try {
    const url = `http://127.0.0.1:${registry.port}/`;
    const consumer = join(temporary, "consumer");
    const npmrc = join(consumer, ".npmrc");
    await mkdir(consumer);
    await writeFile(npmrc, `registry=${url}\n@deerdaily:registry=${url}\n`);
    await writeFile(
      join(consumer, "package.json"),
      JSON.stringify({ private: true, type: "module" }),
    );
    const npmEnv = {
      NPM_CONFIG_REGISTRY: url,
      NPM_CONFIG_USERCONFIG: npmrc,
      NPM_CONFIG_CACHE: join(temporary, "npm-cache"),
    };
    await command("npm", [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `@deerdaily/bot-api@${launcherManifest.version}`,
    ], {
      cwd: consumer,
      env: npmEnv,
    });
    const hostTarget = targetFor(
      process.platform,
      process.arch,
      process.platform === "linux" ? detectLibc() : undefined,
    );
    const expected = new Set([
      "@deerdaily/bot-api",
      "@deerdaily/bot-api-binaries",
      `@deerdaily/bot-api-${hostTarget}`,
    ]);
    assert.deepEqual(
      downloaded,
      expected,
      "npm should download only the launcher, meta-package, and matching platform package",
    );
    // Verify the published package exports map from a consumer directory.
    await command(process.execPath, [
      "--input-type=module",
      "-e",
      'import { startBotApiServer as rootApi } from "@deerdaily/bot-api"; import { startBotApiServer } from "@deerdaily/bot-api/api"; if (typeof rootApi !== "function" || rootApi !== startBotApiServer) process.exit(1);',
    ], { cwd: consumer });
    // Verify npm's installed bin shim executes the CLI on all platforms.
    const shimOutput = await command("npm", [
      "exec",
      "--no",
      "--",
      "bot-api",
      "-e",
      'console.log("shim-ok")',
    ], {
      cwd: consumer,
      env: {
        ...npmEnv,
        TELEGRAM_BOT_API_BINARY: process.execPath,
      },
    });
    assert.equal(shimOutput.trim(), "shim-ok");
    console.log(
      `Validated npm package install, exports, bin shim, and optional dependency filtering for ${hostTarget}`,
    );
  } finally {
    await registry.shutdown();
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}
