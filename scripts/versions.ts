import assert from "node:assert/strict";

export const binaryVersionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-build\.(0|[1-9]\d*))?$/;

export const upstreamVersionPattern =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/;

const MAX_VERSION_COMPONENT = BigInt(Number.MAX_SAFE_INTEGER);

export type BaseVersion = readonly [bigint, bigint, bigint];

export interface ParsedUpstreamVersion {
  base: BaseVersion;
  canonical: string;
}

function capture(match: RegExpMatchArray, index: number): string {
  const value = match[index];
  assert.ok(value !== undefined, `Missing capture group ${index}`);
  return value;
}

export function parseUpstreamVersion(
  value: string,
): ParsedUpstreamVersion | undefined {
  const match = value.match(upstreamVersionPattern);
  if (!match) return undefined;
  const major = BigInt(capture(match, 1));
  const minor = BigInt(capture(match, 2));
  const patch = match[3] === undefined ? 0n : BigInt(match[3]);
  if (
    major > MAX_VERSION_COMPONENT ||
    minor > MAX_VERSION_COMPONENT ||
    patch > MAX_VERSION_COMPONENT
  ) {
    return undefined;
  }
  return {
    base: [major, minor, patch],
    canonical: `${major}.${minor}.${patch}`,
  };
}

export function parseCmakeVersion(
  cmake: string,
): ParsedUpstreamVersion | undefined {
  const match = cmake.match(/project\(TelegramBotApi VERSION ([^\s)]+)/);
  return match ? parseUpstreamVersion(capture(match, 1)) : undefined;
}

export function compareBaseVersions(
  left: readonly bigint[],
  right: readonly bigint[],
): number {
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const a = left[i] ?? 0n;
    const b = right[i] ?? 0n;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

export function versionParts(version: string): {
  base: BaseVersion;
  build?: bigint;
} {
  const match = version.match(binaryVersionPattern);
  assert.ok(
    match,
    "Expected canonical x.y.z or x.y.z-build.N (no leading zeroes)",
  );
  const base: BaseVersion = [
    BigInt(capture(match, 1)),
    BigInt(capture(match, 2)),
    BigInt(capture(match, 3)),
  ];
  const build = match[4] === undefined ? undefined : BigInt(match[4]);
  for (const component of build === undefined ? base : [...base, build]) {
    assert.ok(
      component <= MAX_VERSION_COMPONENT,
      `Version component exceeds npm safe integer limit: ${version}`,
    );
  }
  return { base, build };
}

/** Rebuild counters advance independently of SemVer prerelease precedence. */
export function validateVersionAdvance(previous: string, next: string): void {
  const old = versionParts(previous),
    current = versionParts(next);
  const order = compareBaseVersions(current.base, old.base);
  if (order > 0) return;
  assert.ok(order >= 0, "Cannot move to an older upstream version");
  assert.notEqual(next, previous, "An existing version cannot be changed");
  // A stable upstream release may be followed by -build.1; exact dependency
  // pins deliberately do not follow SemVer's stable-over-prerelease ordering.
  if (old.build !== undefined && current.build !== undefined) {
    assert.ok(current.build > old.build, "Rebuild number must increase");
  }
}
