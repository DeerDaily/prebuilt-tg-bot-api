// biome-ignore-start lint/style/noRestrictedImports: single source of truth for TARGETS (PR #19)
import {
  LAUNCHER_PACKAGE,
  TARGETS,
  type Target,
  type TargetInfo,
  targetById,
  targetFor,
} from "../packages/launcher/src/targets.ts";

// biome-ignore-end lint/style/noRestrictedImports: end TARGETS re-export exemption

export {
  LAUNCHER_PACKAGE,
  TARGETS,
  type Target,
  type TargetInfo,
  targetById,
  targetFor,
};

export const PACKAGE_SCOPE = LAUNCHER_PACKAGE.slice(
  0,
  LAUNCHER_PACKAGE.indexOf("/"),
);
