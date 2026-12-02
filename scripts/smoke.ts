import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";
import { command, type CommandOptions } from "./command.ts";
import { testRegistry } from "./registry.ts";
import { binaryName } from "./targets.ts";

function help(
  program: string,
  args: string[],
  options: CommandOptions = {},
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(program, args, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => stdout += chunk);
    child.stderr.on("data", (chunk: string) => stderr += chunk);
    child.once("error", reject);
    child.once("close", (code) => {
      try {
        assert.equal(code, 0, stdout + stderr);
        // Upstream uses LOG(PLAIN), which writes its help to stderr on some platforms.
        assert.match(stdout + stderr, /Telegram Bot API server/);
        assert.match(stdout + stderr, /--api-id/);
        resolvePromise();
      } catch (error) {
        reject(error);
      }
    });
  });
}

if (process.env.CI !== "true") {
  throw new Error("Native smoke tests are CI-only");
}
const target = process.env.BOT_API_TEST_TARGET!;
const pin = JSON.parse(await readFile("upstream.json", "utf8"));
const launcher = JSON.parse(
  await readFile("packages/launcher/package.json", "utf8"),
);
const packages = JSON.parse(await readFile("dist/packages.json", "utf8"));
const registry = await testRegistry(packages);
const directory = resolve(`dist/smoke-${target}`);
await mkdir(directory, { recursive: true });
const registryUrl = `http://127.0.0.1:${registry.port}/`;
const npmrc = join(directory, ".npmrc");
const env = {
  NPM_CONFIG_REGISTRY: registryUrl,
  NPM_CONFIG_USERCONFIG: npmrc,
  NPM_CONFIG_CACHE: join(directory, "npm-cache"),
};
try {
  await writeFile(
    npmrc,
    `registry=${registryUrl}\n@deerdaily:registry=${registryUrl}\n`,
  );
  await writeFile(
    join(directory, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  await command("npm", [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    `@deerdaily/bot-api@${launcher.version}`,
  ], { cwd: directory, env });
  const installed = join(directory, "node_modules/@deerdaily/bot-api/cli.js");
  await help(process.execPath, [installed, "--help"], { env });
  // Stage the installed package tree for the separate Alpine/Node smoke job.
  if (target.endsWith("-musl")) {
    await command("npm", [
      "install",
      "--force",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `@deerdaily/bot-api-${target}@${pin.version}`,
    ], { cwd: directory, env });
    console.log("Native musl smoke runs under Alpine.");
  }
  // Serve HTTP from the real binary; TELEGRAM_API_* secrets, when present,
  // are inherited and add a credentialed request.
  const binary = resolve(
    `packages/binaries/${target}/bin/${binaryName(target)}`,
  );
  console.log(
    await command(process.execPath, [
      "--import",
      "./scripts/local-resolve.mjs",
      "scripts/http-smoke.ts",
    ], { env: { TELEGRAM_BOT_API_BINARY: binary } }),
  );
  console.log(`Smoke passed: ${target}, binary ${pin.version}`);
} finally {
  await registry.shutdown();
}
