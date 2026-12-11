import { LAUNCHER_PACKAGE } from "../packages/launcher/src/targets.ts";

export {
  LAUNCHER_PACKAGE,
  TARGETS,
  type Target,
  type TargetInfo,
  targetById,
  targetFor,
} from "../packages/launcher/src/targets.ts";

export const PACKAGE_SCOPE = LAUNCHER_PACKAGE.slice(
  0,
  LAUNCHER_PACKAGE.indexOf("/"),
);
