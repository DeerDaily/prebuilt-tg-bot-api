import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import process from "node:process";

const require = createRequire(import.meta.url);

/** Return the npm platform suffix, rejecting unsupported combinations. */
export function targetFor(platform: string, arch: string): string {
  if (
    platform === "linux" &&
    (arch === "x64" || arch === "arm64")
  ) {
    return `${platform}-${arch}`;
  }
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "win32" && arch === "x64") return "win32-x64";
  throw new Error(
    `Unsupported Telegram Bot API target: ${platform}-${arch}. Set TELEGRAM_BOT_API_BINARY to a custom build.`,
  );
}

/** Resolve the installed optional package. Never downloads or runs install scripts. */
export function resolveBinaryPath(): string {
  const name = `@deerdaily/bot-api-${targetFor(process.platform, process.arch)}`;
  const executable = process.platform === "win32"
    ? "telegram-bot-api.exe"
    : "telegram-bot-api";
  try {
    const binary = join(
      dirname(require.resolve(`${name}/package.json`)),
      "bin",
      executable,
    );
    if (!existsSync(binary)) throw new Error(`Missing executable: ${binary}`);
    return binary;
  } catch (cause) {
    // Preserve Deno permission errors instead of masking them as missing packages.
    if (cause instanceof Error && cause.name === "NotCapable") throw cause;
    throw new Error(
      `Cannot resolve ${name}. Install optional dependencies (do not use --omit=optional), or set TELEGRAM_BOT_API_BINARY.`,
      { cause },
    );
  }
}

export function resolveBinary(): string {
  const override = process.env.TELEGRAM_BOT_API_BINARY;
  if (override) return override;
  return resolveBinaryPath();
}
