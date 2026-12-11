export const LAUNCHER_PACKAGE = "@deerdaily/bot-api";

interface TargetDescriptor {
  readonly id: string;
  readonly os: string;
  readonly cpu: string;
  readonly packageName: string;
  readonly binaryName: string;
  readonly releaseAssetName: string;
}

export const TARGETS = [
  {
    id: "linux-x64",
    os: "linux",
    cpu: "x64",
    packageName: "@deerdaily/bot-api-linux-x64",
    binaryName: "telegram-bot-api",
    releaseAssetName: "telegram-bot-api-linux-x64",
  },
  {
    id: "linux-arm64",
    os: "linux",
    cpu: "arm64",
    packageName: "@deerdaily/bot-api-linux-arm64",
    binaryName: "telegram-bot-api",
    releaseAssetName: "telegram-bot-api-linux-arm64",
  },
  {
    id: "darwin-arm64",
    os: "darwin",
    cpu: "arm64",
    packageName: "@deerdaily/bot-api-darwin-arm64",
    binaryName: "telegram-bot-api",
    releaseAssetName: "telegram-bot-api-darwin-arm64",
  },
  {
    id: "win32-x64",
    os: "win32",
    cpu: "x64",
    packageName: "@deerdaily/bot-api-win32-x64",
    binaryName: "telegram-bot-api.exe",
    releaseAssetName: "telegram-bot-api-win32-x64.exe",
  },
] as const satisfies readonly TargetDescriptor[];

export type Target = (typeof TARGETS)[number]["id"];
export type TargetInfo = (typeof TARGETS)[number];

/** Return the npm platform suffix, rejecting unsupported combinations. */
export function targetFor(platform: string, arch: string): Target {
  const match = TARGETS.find((t) => t.os === platform && t.cpu === arch);
  if (match) return match.id;
  throw new Error(
    `Unsupported Telegram Bot API target: ${platform}-${arch}. Set TELEGRAM_BOT_API_BINARY to a custom build.`,
  );
}

/** Look up a target descriptor by id, rejecting unknown targets. */
export function targetById(id: string): TargetInfo {
  const match = TARGETS.find((t) => t.id === id);
  if (match) return match;
  throw new Error(
    `Unknown Telegram Bot API target: ${id} (expected one of ${TARGETS.map((t) => t.id).join(", ")})`,
  );
}
