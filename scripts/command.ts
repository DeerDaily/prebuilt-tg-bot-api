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

export interface RunCommandOptions extends CommandOptions {
  streamStderr?: boolean;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function isMain(meta: { url: string; main?: unknown }): boolean {
  if (typeof meta.main === "boolean") return meta.main;
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(meta.url))
    );
  } catch {
    return false;
  }
}

export function mergeEnv(
  overrides: Record<string, string | undefined>,
  base: NodeJS.ProcessEnv = process.env,
  caseInsensitive = process.platform === "win32",
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (caseInsensitive) {
      const upper = key.toUpperCase();
      for (const existing of Object.keys(env)) {
        if (existing.toUpperCase() === upper) delete env[existing];
      }
    } else {
      delete env[key];
    }
    // Preserve explicit undefined overrides so Node omits the key from the
    // child process while also suppressing auto-propagated vars like NODE_V8_COVERAGE.
    env[key] = value;
  }
  return env;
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
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  const streamStderr = options.streamStderr ?? true;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, argv, {
      cwd: options.cwd,
      env: options.env ? mergeEnv(options.env) : process.env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (streamStderr) process.stderr.write(chunk);
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolvePromise({ code: code ?? (signal ? 1 : 0), stdout, stderr });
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
    if (!(await exists(join(directory, "npm.cmd")))) continue;
    let cli = join(directory, "node_modules", "npm", "bin", "npm-cli.js");
    if (!(await exists(cli))) {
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
      if (prefix && (await exists(upgraded))) cli = upgraded;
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

export async function runCommand(
  program: string,
  args: string[],
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  const { executable, argv } = await invocation(program, args, options.cwd);
  return await runOutput(executable, argv, {
    ...options,
    streamStderr: options.streamStderr ?? false,
  });
}

export async function command(
  program: string,
  args: string[],
  options: CommandOptions = {},
): Promise<string> {
  const result = await runCommand(program, args, {
    ...options,
    streamStderr: true,
  });
  if (result.code !== 0) {
    const label = args[0] ? `${program} ${args[0]}` : program;
    const output = [result.stdout.trim(), result.stderr.trim()]
      .filter(Boolean)
      .join("\n");
    throw new Error(
      output
        ? `${label} failed (${result.code}): ${output}`
        : `${label} failed (${result.code})`,
    );
  }
  return result.stdout;
}
