import assert from "node:assert/strict";
import { join } from "node:path";
import {
  readSourceLauncherManifest,
  readUpstreamPin,
  type SourceLauncherManifest,
  type UpstreamPin,
} from "./manifests.ts";
import { TARGETS } from "./targets.ts";

export function expectedOptionalDependencies(
  version: string,
): Record<string, string> {
  return Object.fromEntries(
    TARGETS.map((target) => [target.packageName, version]),
  );
}

export async function checkVersions(root = "."): Promise<{
  pin: UpstreamPin;
  launcher: SourceLauncherManifest;
}> {
  assert.equal(
    new Set(TARGETS.map((target) => target.id)).size,
    TARGETS.length,
    "Target ids must be unique in packages/launcher/src/targets.ts",
  );
  const pin = await readUpstreamPin(join(root, "upstream.json"));
  const launcher = await readSourceLauncherManifest(
    join(root, "packages/launcher/package.json"),
  );
  return { pin, launcher };
}
