import assert from "node:assert/strict";
import process from "node:process";
// biome-ignore-start lint/style/noRestrictedImports: single source of truth for TARGETS (PR #19)
import {
  LAUNCHER_PACKAGE,
  TARGETS,
  type TargetInfo,
  targetFor,
} from "../packages/launcher/src/targets.ts";

// biome-ignore-end lint/style/noRestrictedImports: end TARGETS re-export exemption

export { LAUNCHER_PACKAGE, TARGETS, type TargetInfo, targetFor };

export const PACKAGE_SCOPE = LAUNCHER_PACKAGE.slice(
  0,
  LAUNCHER_PACKAGE.indexOf("/"),
);

export const RUNNER_BY_TARGET = {
  "linux-x64": {
    build: "blacksmith-8vcpu-ubuntu-2404",
    smoke: "ubuntu-24.04",
  },
  "linux-arm64": {
    build: "blacksmith-16vcpu-ubuntu-2404-arm",
    smoke: "ubuntu-24.04-arm",
  },
  "darwin-arm64": {
    build: "blacksmith-6vcpu-macos-15",
    smoke: "blacksmith-6vcpu-macos-15",
  },
  "win32-x64": {
    build: "blacksmith-8vcpu-windows-2025",
    smoke: "windows-latest",
  },
} as const satisfies Record<TargetInfo["id"], { build: string; smoke: string }>;

export function hostSmokeTarget(
  expectedId = process.env.BOT_API_TEST_TARGET,
): TargetInfo {
  assert.ok(expectedId, "BOT_API_TEST_TARGET must be set");
  const host = targetFor(process.platform, process.arch);
  assert.equal(
    host.id,
    expectedId,
    `Host ${host.id} does not match BOT_API_TEST_TARGET=${expectedId}; check RUNNER_BY_TARGET in scripts/targets.ts`,
  );
  return host;
}
