import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
}

export function isMain(url: string): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function runOutput(
  executable: string,
  argv: string[],
  options: CommandOptions = {},
): Promise<{ code: number; stdout: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, argv, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      shell: false,
      stdio: ["ignore", "pipe", "inherit"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => stdout += chunk);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolvePromise({ code: code ?? (signal ? 1 : 0), stdout });
    });
  });
}

/** Select npm's CLI on Windows using the running Node binary, without cmd.exe. */
export async function windowsNpmInvocation(
  args: string[],
  paths = (process.env.PATH ?? "").split(";"),
  cwd?: string,
): Promise<{ executable: string; argv: string[] }> {
  for (const entry of paths) {
    if (!entry) continue;
    const directory = resolve(entry.replace(/^"|"$/g, ""));
    // Version-manager native shims (for example Volta) can execute directly.
    const exe = join(directory, "npm.exe");
    if (await exists(exe)) return { executable: exe, argv: args };
    if (!await exists(join(directory, "npm.cmd"))) continue;
    let cli = join(directory, "node_modules", "npm", "bin", "npm-cli.js");
    if (!await exists(cli)) {
      throw new Error(
        `Unsupported npm.cmd shim in ${directory}; use an npm installation with its JavaScript entrypoint`,
      );
    }
    // Always execute npm's JS entrypoint with the current Node runtime rather
    // than any adjacent node.exe found next to npm.cmd.
    const executable = process.execPath;
    const prefixScript = join(
      directory,
      "node_modules",
      "npm",
      "bin",
      "npm-prefix.js",
    );
    if (await exists(prefixScript)) {
      const result = await runOutput(executable, [prefixScript], { cwd });
      if (result.code !== 0) {
        throw new Error("Cannot resolve npm's configured global prefix");
      }
      const prefix = result.stdout.trim();
      const upgraded = join(prefix, "node_modules", "npm", "bin", "npm-cli.js");
      if (prefix && await exists(upgraded)) cli = upgraded;
    }
    return { executable, argv: [cli, ...args] };
  }
  throw new Error("Cannot locate npm on PATH");
}

/** CI helper; run npm's JavaScript entrypoint directly on Windows, without a shell. */
async function invocation(
  program: string,
  args: string[],
  cwd?: string,
): Promise<{ executable: string; argv: string[] }> {
  if (program === "npm" && process.platform === "win32") {
    return await windowsNpmInvocation(args, undefined, cwd);
  }
  return { executable: program, argv: args };
}

export async function command(
  program: string,
  args: string[],
  options: CommandOptions = {},
): Promise<string> {
  const { executable, argv } = await invocation(program, args, options.cwd);
  const result = await runOutput(executable, argv, options);
  if (result.code !== 0) {
    throw new Error(
      `${program} ${args[0] ?? ""} failed (${result.code}): ${result.stdout}`,
    );
  }
  return result.stdout;
}

/** Preserve npm's interactive browser/OTP authentication on the maintainer's CLI. */
export async function interactiveCommand(
  program: string,
  args: string[],
): Promise<void> {
  const { executable, argv } = await invocation(program, args);
  const code = await new Promise<number>((resolvePromise, reject) => {
    const child = spawn(executable, argv, {
      shell: false,
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("close", (exitCode, signal) => {
      resolvePromise(exitCode ?? (signal ? 1 : 0));
    });
  });
  if (code !== 0) {
    throw new Error(`${program} ${args[0] ?? ""} failed (${code})`);
  }
}
