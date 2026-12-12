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
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildLauncher } from "./build-npm.ts";
import { expectedOptionalDependencies } from "./check-versions.ts";
import { command } from "./command.ts";
import {
  type PackedPackage,
  readBinaryManifest,
  readLauncherManifest,
  readUpstreamPin,
} from "./manifests.ts";
import { installFromTestRegistry, testRegistry } from "./registry.ts";
import { packPackage } from "./release.ts";
import {
  LAUNCHER_PACKAGE,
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
    const manifest = await readBinaryManifest(join(stage, "package.json"));
    packages.push(await packPackage(stage, tarballs, manifest));
  }
  const launcherManifest = await readLauncherManifest(
    "dist/npm-launcher/package.json",
  );
  assert.equal(
    launcherManifest.private,
    undefined,
    "Built npm launcher manifest must not be marked private",
  );
  const pin = await readUpstreamPin("upstream.json");
  assert.equal(
    launcherManifest.dependencies,
    undefined,
    "Built npm launcher manifest must omit dependencies",
  );
  assert.deepEqual(
    launcherManifest.optionalDependencies,
    expectedOptionalDependencies(pin.version),
    "Built npm launcher optionalDependencies must match the supported targets and upstream.json version",
  );
  packages.push(
    await packPackage("dist/npm-launcher", tarballs, launcherManifest),
  );

  const downloaded = new Set<string>();
  const registry = await testRegistry(packages, tarballs, (name) =>
    downloaded.add(name),
  );
  try {
    const consumer = join(temporary, "consumer");
    const { env: npmEnv } = await installFromTestRegistry(registry, {
      directory: consumer,
      packageSpec: `${LAUNCHER_PACKAGE}@${launcherManifest.version}`,
      cacheDir: join(temporary, "npm-cache"),
    });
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
    const unexportedSpecifiers = [
      "@deerdaily/bot-api/api",
      "@deerdaily/bot-api/src/api.js",
      "@deerdaily/bot-api/src/binary.js",
      "@deerdaily/bot-api/src/process.js",
      "@deerdaily/bot-api/src/targets.js",
      "@deerdaily/bot-api/cli.js",
    ];
    const exportsCheckScript = [
      'import { startBotApiServer } from "@deerdaily/bot-api";',
      'if (typeof startBotApiServer !== "function") {',
      '  throw new Error("Expected startBotApiServer function export");',
      "}",
      "const unexpected = [];",
      `for (const specifier of ${JSON.stringify(unexportedSpecifiers)}) {`,
      "  try {",
      "    import.meta.resolve(specifier);",
      "    unexpected.push(specifier);",
      "  } catch (error) {",
      '    if (error?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;',
      "  }",
      "}",
      "if (unexpected.length > 0) {",
      '  throw new Error("Expected unexported subpaths to fail with ERR_PACKAGE_PATH_NOT_EXPORTED: " + unexpected.join(", "));',
      "}",
    ].join("\n");
    await command(
      process.execPath,
      ["--input-type=module", "-e", exportsCheckScript],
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
