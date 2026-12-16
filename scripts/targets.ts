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

export function assertHostTarget(
  expectedId = process.env.BOT_API_TARGET,
): TargetInfo {
  assert.ok(expectedId, "BOT_API_TARGET must be set");
  const host = targetFor(process.platform, process.arch);
  assert.equal(
    host.id,
    expectedId,
    `Host ${host.id} does not match BOT_API_TARGET=${expectedId}; check the matrix in .github/workflows/build-binaries.yml`,
  );
  return host;
}
