import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { buildLauncher } from "./build-npm.ts";
import { command, runCommand } from "./command.ts";
import {
  assertExactBinaryPins,
  type PackedPackage,
  readBuiltLauncherManifest,
  readSourceLauncherManifest,
  readUpstreamPin,
  writeBinaryManifest,
} from "./manifests.ts";
import { installFromTestRegistry, testRegistry } from "./registry.ts";
import { packPackage } from "./release.ts";
import {
  LAUNCHER_PACKAGE,
  TARGETS,
  type TargetInfo,
  targetFor,
} from "./targets.ts";

// Validate the npm launcher's dependency graph, exports, declarations, and
// optional-dependency platform filtering using JS-only package fixtures.
await buildLauncher();

const temporary = await mkdtemp(join(tmpdir(), "bot-api-package-check-"));
const tarballs = join(temporary, "tarballs");
await mkdir(tarballs);
try {
  const pin = await readUpstreamPin("upstream.json");
  const packages: PackedPackage[] = [];
  for (const target of TARGETS) {
    const stage = join(temporary, target.id);
    await writeBinaryManifest(stage, target, pin.version);
    packages.push(await packPackage(stage, tarballs));
  }
  const sourceLauncher = await readSourceLauncherManifest();
  const launcherManifest = await readBuiltLauncherManifest(
    "dist/npm-launcher/package.json",
  );
  assert.equal(
    launcherManifest.version,
    sourceLauncher.version,
    "Built npm launcher version must match packages/launcher/package.json",
  );
  assertExactBinaryPins(
    launcherManifest.optionalDependencies,
    pin.version,
    "dist/npm-launcher/package.json",
  );
  packages.push(await packPackage("dist/npm-launcher", tarballs));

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
    let hostTarget: TargetInfo | undefined;
    try {
      hostTarget = targetFor(process.platform, process.arch);
    } catch {
      // Unsupported hosts should install only the launcher.
    }
    const expected = new Set([
      LAUNCHER_PACKAGE,
      ...(hostTarget ? [hostTarget.packageName] : []),
    ]);
    assert.deepEqual(
      downloaded,
      expected,
      hostTarget
        ? "npm should download only the launcher and matching platform package"
        : "npm should download only the launcher on unsupported hosts",
    );

    // Verify the installed package exposes only the root export and exact binary pins.
    const packageRoot = join(consumer, "node_modules", LAUNCHER_PACKAGE);
    const installedManifest = await readBuiltLauncherManifest(
      join(packageRoot, "package.json"),
    );
    assert.equal(installedManifest.version, sourceLauncher.version);
    assertExactBinaryPins(
      installedManifest.optionalDependencies,
      pin.version,
      "installed launcher package.json",
    );
    assert.deepEqual(
      Object.keys(
        (installedManifest.exports as Record<string, unknown> | undefined) ??
          {},
      ),
      ["."],
    );

    const exportsCheckScript = `
      import * as mod from "${LAUNCHER_PACKAGE}";
      if (Object.keys(mod).join(",") !== "startBotApiServer" || typeof mod.startBotApiServer !== "function") {
        throw new Error("Expected only startBotApiServer export, got: " + Object.keys(mod).join(", "));
      }
      for (const specifier of ["${LAUNCHER_PACKAGE}/src/api.js", "${LAUNCHER_PACKAGE}/cli.js"]) {
        try {
          import.meta.resolve(specifier);
          throw new Error("Expected unexported subpath to fail: " + specifier);
        } catch (error) {
          if (error?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
        }
      }
    `;
    await command(
      process.execPath,
      ["--input-type=module", "-e", exportsCheckScript],
      { cwd: consumer },
    );

    // Verify only one self-contained mod.d.ts is shipped and compiles without @types/node.
    const declarations: string[] = [];
    for (const entry of await readdir(packageRoot, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile() || !entry.name.endsWith(".d.ts")) continue;
      const rel = relative(packageRoot, join(entry.parentPath, entry.name));
      if (rel.split(sep).includes("node_modules")) continue;
      declarations.push(rel.split(sep).join("/"));
    }
    assert.deepEqual(declarations, ["mod.d.ts"]);
    const dtsSource = await readFile(join(packageRoot, "mod.d.ts"), "utf8");
    const pre = ts.preProcessFile(dtsSource, true, true);
    assert.deepEqual(
      {
        importedFiles: pre.importedFiles,
        referencedFiles: pre.referencedFiles,
        typeReferenceDirectives: pre.typeReferenceDirectives,
        libReferenceDirectives: pre.libReferenceDirectives,
        ambientExternalModules: pre.ambientExternalModules ?? [],
      },
      {
        importedFiles: [],
        referencedFiles: [],
        typeReferenceDirectives: [],
        libReferenceDirectives: [],
        ambientExternalModules: [],
      },
      "Published mod.d.ts must be self-contained; declare public types directly in packages/launcher/mod.ts",
    );

    await writeFile(
      join(consumer, "check-types.ts"),
      `import { type BotApiOptions, type BotApiServer, startBotApiServer } from "@deerdaily/bot-api";
// @ts-expect-error internal helper must not be exported
import { createServer } from "@deerdaily/bot-api";
// @ts-expect-error unexported subpath must not be importable
import type {} from "@deerdaily/bot-api/mod.js";
// @ts-expect-error internal subpath must not be importable
import type {} from "@deerdaily/bot-api/src/api.js";
const options: BotApiOptions = { apiId: 1, apiHash: "test" };
// @ts-expect-error port must be a number
const badOptions: BotApiOptions = { apiId: 1, apiHash: "test", port: "8081" };
const start: (options: BotApiOptions) => BotApiServer = startBotApiServer;
const use = async (server: BotApiServer): Promise<number | undefined> => {
  await server.ready();
  await server.stop();
  return server.pid;
};
void options;
void badOptions;
void start;
void use;
void createServer;
`,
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

    const runShim = (
      args: string[],
      envOverrides: Record<string, string | undefined>,
    ) =>
      runCommand("npm", ["exec", "--no", "--", "bot-api", ...args], {
        cwd: consumer,
        env: { ...npmEnv, ...envOverrides },
      });

    // Verify npm's installed bin shim executes the CLI via override on all platforms.
    const shimResult = await runShim(["-e", 'console.log("shim-ok")'], {
      TELEGRAM_BOT_API_BINARY: process.execPath,
    });
    assert.equal(shimResult.code, 0, shimResult.stdout + shimResult.stderr);
    assert.equal(shimResult.stdout.trim(), "shim-ok");

    if (hostTarget) {
      const cleanEnv = {
        TELEGRAM_BOT_API_BINARY: undefined,
        NODE_PATH: undefined,
      };
      const missingResult = await runShim(["--help"], cleanEnv);
      assert.notEqual(missingResult.code, 0);
      assert.ok(
        missingResult.stderr.includes(
          `Cannot resolve ${hostTarget.packageName}`,
        ),
        missingResult.stderr,
      );

      // Verify resolved platform package binary is executed whether hoisted or nested.
      const requireFromLauncher = createRequire(
        join(packageRoot, "package.json"),
      );
      const manifestPath = requireFromLauncher.resolve(
        `${hostTarget.packageName}/package.json`,
      );
      const relativeManifest = relative(
        await realpath(consumer),
        await realpath(manifestPath),
      );
      assert.ok(
        relativeManifest &&
          !relativeManifest.startsWith("..") &&
          !isAbsolute(relativeManifest),
        `Expected resolved platform package inside consumer directory, got ${manifestPath}`,
      );
      const binDir = join(dirname(manifestPath), "bin");
      await mkdir(binDir, { recursive: true });
      const binPath = join(binDir, hostTarget.binaryName);
      if (process.platform === "win32") {
        await copyFile(process.execPath, binPath);
      } else {
        await symlink(process.execPath, binPath);
      }
      const resolvedResult = await runShim(
        ["-e", 'console.log("resolved-ok")'],
        cleanEnv,
      );
      assert.equal(
        resolvedResult.code,
        0,
        resolvedResult.stdout + resolvedResult.stderr,
      );
      assert.equal(resolvedResult.stdout.trim(), "resolved-ok");
    }
    console.log(
      `Validated npm package install, exports, binary resolution, bin shim, and optional dependency filtering for ${
        hostTarget?.id ??
        `${process.platform}-${process.arch} (unsupported native target)`
      }`,
    );
  } finally {
    await registry.shutdown();
  }
} finally {
  await rm(temporary, { recursive: true, force: true });
}
