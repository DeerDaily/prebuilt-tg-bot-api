import { resolveBinaryPath } from "@deerdaily/bot-api-binaries";
import process from "node:process";

export function resolveBinary(): string {
  const override = process.env.TELEGRAM_BOT_API_BINARY;
  if (override) return override;
  return resolveBinaryPath();
}
