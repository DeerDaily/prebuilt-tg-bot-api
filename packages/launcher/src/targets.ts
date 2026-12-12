export const LAUNCHER_PACKAGE = "@deerdaily/bot-api";

type BinaryExt<Os extends string> = Os extends "win32" ? ".exe" : "";

interface TargetDescriptor<
  Os extends string = string,
  Cpu extends string = string,
> {
  readonly id: `${Os}-${Cpu}`;
  readonly os: Os;
  readonly cpu: Cpu;
  readonly packageName: `${typeof LAUNCHER_PACKAGE}-${Os}-${Cpu}`;
  readonly binaryName: `telegram-bot-api${BinaryExt<Os>}`;
  readonly releaseAssetName: `telegram-bot-api-${Os}-${Cpu}${BinaryExt<Os>}`;
}

function defineTarget<const Os extends string, const Cpu extends string>(
  os: Os,
  cpu: Cpu,
): TargetDescriptor<Os, Cpu> {
  const id = `${os}-${cpu}` as const;
  const ext = (os === "win32" ? ".exe" : "") as BinaryExt<Os>;
  return {
    id,
    os,
    cpu,
    packageName: `${LAUNCHER_PACKAGE}-${id}`,
    binaryName: `telegram-bot-api${ext}`,
    releaseAssetName: `telegram-bot-api-${id}${ext}`,
  };
}

export const TARGETS = [
  defineTarget("linux", "x64"),
  defineTarget("linux", "arm64"),
  defineTarget("darwin", "arm64"),
  defineTarget("win32", "x64"),
] as const;

export type TargetInfo = (typeof TARGETS)[number];

/** Return the target descriptor for a Node platform/arch pair. */
export function targetFor(platform: string, arch: string): TargetInfo {
  const match = TARGETS.find((t) => t.os === platform && t.cpu === arch);
  if (match) return match;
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
