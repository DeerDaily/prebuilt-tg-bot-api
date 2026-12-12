import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import process from "node:process";
import { targetFor } from "./targets.ts";

const require = createRequire(import.meta.url);

/** Resolve the override or installed optional package. Never downloads or runs install scripts. */
export function resolveBinary(): string {
  const override = process.env.TELEGRAM_BOT_API_BINARY;
  if (override) return override;
  const target = targetFor(process.platform, process.arch);
  try {
    const binary = join(
      dirname(require.resolve(`${target.packageName}/package.json`)),
      "bin",
      target.binaryName,
    );
    if (!existsSync(binary)) throw new Error(`Missing executable: ${binary}`);
    return binary;
  } catch (cause) {
    // Preserve Deno permission errors instead of masking them as missing packages.
    if (cause instanceof Error && cause.name === "NotCapable") throw cause;
    throw new Error(
      `Cannot resolve ${target.packageName}. Install optional dependencies (do not use --omit=optional), or set TELEGRAM_BOT_API_BINARY.`,
      { cause },
    );
  }
}
