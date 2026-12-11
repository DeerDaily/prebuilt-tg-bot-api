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
import { fileURLToPath } from "node:url";
import type { PackedPackage } from "./assemble.ts";
import { buildLauncher } from "./build-npm.ts";
import { command } from "./command.ts";
import { testRegistry } from "./registry.ts";
import {
  LAUNCHER_PACKAGE,
  PACKAGE_SCOPE,
  TARGETS,
  type Target,
  targetById,
  targetFor,
} from "./targets.ts";

// Validate the npm launcher's dependency graph and optional-dependency
// platform filtering before registry setup, using JS-only package fixtures.
// Native payloads are independently tested by build-binaries.
await buildLauncher();

const temporary = await mkdtemp(join(tmpdir(), "bot-api-package-check-"));
const tarballs = join(temporary, "tarballs");
await mkdir(tarballs);
try {
  const packages: PackedPackage[] = [];
  for (const target of TARGETS) {
    const stage = join(temporary, target.id);
    await mkdir(stage);
    await copyFile(
      `packages/binaries/${target.id}/package.json`,
      join(stage, "package.json"),
    );
    const manifest = JSON.parse(
      await readFile(join(stage, "package.json"), "utf8"),
    );
    const info = JSON.parse(
      await command(
        "npm",
        ["pack", "--ignore-scripts", "--json", "--pack-destination", tarballs],
        { cwd: stage },
      ),
    )[manifest.name];
    packages.push({
      name: manifest.name,
      version: manifest.version,
      manifest,
      filename: info.filename,
      integrity: info.integrity,
      shasum: info.shasum,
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
  const pin = JSON.parse(await readFile("upstream.json", "utf8"));
  assert.equal(
    launcherManifest.dependencies,
    undefined,
    "Built npm launcher manifest must omit dependencies",
  );
  assert.deepEqual(
    launcherManifest.optionalDependencies,
    Object.fromEntries(
      TARGETS.map((target) => [target.packageName, pin.version]),
    ),
    "Built npm launcher optionalDependencies must match the supported targets and upstream.json version",
  );
  const launcherInfo = JSON.parse(
    await command(
      "npm",
      ["pack", "--ignore-scripts", "--json", "--pack-destination", tarballs],
      { cwd: resolve("dist/npm-launcher") },
    ),
  )[launcherManifest.name];
  packages.push({
    name: launcherManifest.name,
    version: launcherManifest.version,
    manifest: launcherManifest,
    filename: launcherInfo.filename,
    integrity: launcherInfo.integrity,
    shasum: launcherInfo.shasum,
  });

  const downloaded = new Set<string>();
  const registry = await testRegistry(packages, tarballs, (name) =>
    downloaded.add(name),
  );
  try {
    const url = `http://127.0.0.1:${registry.port}/`;
    const consumer = join(temporary, "consumer");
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
    const npmEnv = {
      NPM_CONFIG_REGISTRY: url,
      NPM_CONFIG_USERCONFIG: npmrc,
      NPM_CONFIG_CACHE: join(temporary, "npm-cache"),
    };
    await command(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        `${LAUNCHER_PACKAGE}@${launcherManifest.version}`,
      ],
      {
        cwd: consumer,
        env: npmEnv,
      },
    );
    let hostTarget: Target | undefined;
    try {
      hostTarget = targetFor(process.platform, process.arch);
    } catch {
      // Unsupported hosts should install only the launcher.
    }
    const expected = new Set([
      LAUNCHER_PACKAGE,
      ...(hostTarget ? [targetById(hostTarget).packageName] : []),
    ]);
    assert.deepEqual(
      downloaded,
      expected,
      hostTarget
        ? "npm should download only the launcher and matching platform package"
        : "npm should download only the launcher on unsupported hosts",
    );
    // Verify the published package exports map from a consumer directory.
    await command(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'import { startBotApiServer } from "@deerdaily/bot-api"; if (typeof startBotApiServer !== "function") process.exit(1); try { await import("@deerdaily/bot-api/api"); process.exit(1); } catch (error) { if (error?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error; }',
      ],
      { cwd: consumer },
    );
    // Verify published declarations are self-contained without @types/node or
    // relative .ts import specifiers (works with skipLibCheck: false).
    const packageRoot = join(consumer, "node_modules", LAUNCHER_PACKAGE);
    const entryDeclaration = await readFile(
      join(packageRoot, "mod.d.ts"),
      "utf8",
    );
    assert.match(
      entryDeclaration,
      /from ["']\.\/src\/api\.js["']/,
      "Published mod.d.ts should re-export from ./src/api.js",
    );
    assert.doesNotMatch(
      entryDeclaration,
      /\.ts["']/,
      "Published mod.d.ts should not reference .ts specifiers",
    );
    const declaration = await readFile(
      join(packageRoot, "src", "api.d.ts"),
      "utf8",
    );
    assert.doesNotMatch(
      declaration,
      /\bimport\b|\bcreateServer\b|\bAbortSignal\b|\.ts["']/,
      "Published declarations should expose only the public self-contained API",
    );
    await writeFile(
      join(consumer, "check-types.ts"),
      [
        'import { type BotApiOptions, type BotApiServer, startBotApiServer } from "@deerdaily/bot-api";',
        'const options: BotApiOptions = { apiId: 1, apiHash: "test" };',
        "const start: (options: BotApiOptions) => BotApiServer = startBotApiServer;",
        "void options;",
        "void start;",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(consumer, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2024",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          lib: ["ES2024"],
          types: [],
          strict: true,
          skipLibCheck: false,
          noEmit: true,
        },
        files: ["check-types.ts"],
      }),
    );
    const tsc = fileURLToPath(
      new URL("../node_modules/typescript/bin/tsc", import.meta.url),
    );
    await command(process.execPath, [
      tsc,
      "-p",
      join(consumer, "tsconfig.json"),
    ]);
    // Verify npm's installed bin shim executes the CLI on all platforms.
    const shimOutput = await command(
      "npm",
      ["exec", "--no", "--", "bot-api", "-e", 'console.log("shim-ok")'],
      {
        cwd: consumer,
        env: {
          ...npmEnv,
          TELEGRAM_BOT_API_BINARY: process.execPath,
        },
      },
    );
    assert.equal(shimOutput.trim(), "shim-ok");
    console.log(
      `Validated npm package install, exports, bin shim, and optional dependency filtering for ${
        hostTarget ??
        `${process.platform}-${process.arch} (unsupported native target)`
      }`,
    );
  } finally {
    await registry.shutdown();
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}
