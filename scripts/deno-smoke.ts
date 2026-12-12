import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import type { PackedPackage } from "./assemble.ts";
import { configureDenoTestRegistry, testRegistry } from "./registry.ts";
import { PACKAGES_DIR } from "./release.ts";
import { LAUNCHER_PACKAGE, targetById } from "./targets.ts";
import { listening, runDeno, unusedPort } from "./test-helpers.ts";

if (process.env.CI !== "true") {
  throw new Error("Native smoke tests are CI-only");
}
const targetEnv = process.env.BOT_API_TEST_TARGET;
assert.ok(targetEnv, "BOT_API_TEST_TARGET must be set");
const target = targetById(targetEnv);
const pin = JSON.parse(await readFile("upstream.json", "utf8")) as {
  version: string;
};
const launcher = JSON.parse(
  await readFile("packages/launcher/package.json", "utf8"),
) as { version: string };
const packages = JSON.parse(
  await readFile("dist/packages.json", "utf8"),
) as PackedPackage[];

const root = await mkdtemp(join(tmpdir(), "bot-api-deno-smoke-"));
try {
  const downloaded = new Set<string>();
  const registry = await testRegistry(packages, PACKAGES_DIR, (name) =>
    downloaded.add(name),
  );
  try {
    const consumer = join(root, "consumer");
    const denoDir = join(root, "deno-dir");
    await configureDenoTestRegistry(registry, consumer);

    // 1. CLI via npm: specifier with TELEGRAM_BOT_API_BINARY unset and --no-prompt.
    const helpResult = await runDeno(
      [
        "run",
        "--no-prompt",
        "--allow-read",
        "--allow-env",
        "--allow-run",
        `npm:${LAUNCHER_PACKAGE}@${launcher.version}`,
        "--help",
      ],
      { cwd: consumer, denoDir },
    );
    const helpOutput = helpResult.stdout + helpResult.stderr;
    assert.equal(helpResult.code, 0, helpOutput);
    assert.match(helpOutput, /Telegram Bot API server/);
    assert.match(helpOutput, /--api-id/);
    assert.deepEqual(
      downloaded,
      new Set([LAUNCHER_PACKAGE, target.packageName]),
      "Deno should download only the launcher and matching platform package",
    );

    // 2. Programmatic API via npm: specifier with TELEGRAM_BOT_API_BINARY unset and --no-prompt.
    const scriptPath = join(consumer, "smoke-api.ts");
    await writeFile(
      scriptPath,
      [
        `import { startBotApiServer } from "npm:${LAUNCHER_PACKAGE}@${launcher.version}";`,
        "const [portText, dir] = Deno.args;",
        "const port = Number(portText);",
        "const server = startBotApiServer({",
        "  apiId: 1,",
        '  apiHash: "0".repeat(32),',
        "  port,",
        "  local: true,",
        "  dir,",
        "});",
        "try {",
        "  await server.ready();",
        "  if (!server.pid || server.pid <= 0) {",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Interpolation belongs to the generated script.
        "    throw new Error(`Expected positive pid, got ${server.pid}`);",
        "  }",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Interpolation belongs to the generated script.
        "  console.log(`deno-smoke-ready ${server.pid}`);",
        "} finally {",
        "  await server.stop();",
        "}",
        "",
      ].join("\n"),
    );

    const errors: unknown[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const port = await unusedPort();
      const dataDir = join(root, `data-${attempt}`);
      await mkdir(dataDir);
      try {
        const result = await runDeno(
          [
            "run",
            "--no-prompt",
            "--allow-read",
            "--allow-env",
            "--allow-run",
            `--allow-net=127.0.0.1:${port}`,
            scriptPath,
            String(port),
            dataDir,
          ],
          { cwd: consumer, denoDir },
        );
        assert.equal(result.code, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /deno-smoke-ready \d+/);
        assert.equal(
          await listening(port),
          false,
          "Server did not release its listener after stop()",
        );
        break;
      } catch (error) {
        errors.push(error);
        if (attempt === 3) {
          throw new AggregateError(
            errors,
            "Deno native API smoke failed after three fresh ports",
          );
        }
        console.warn(
          `Deno smoke attempt ${attempt} failed; retrying with a fresh port: ${error}`,
        );
      }
    }

    console.log(`Deno smoke passed: ${target.id}, binary ${pin.version}`);
  } finally {
    await registry.shutdown();
  }
} finally {
  await rm(root, { recursive: true, force: true }).catch((error) =>
    console.warn(`Could not remove ${root}: ${error}`),
  );
}
