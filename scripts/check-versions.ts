import assert from "node:assert/strict";
import { basename, extname, join } from "node:path";
import { isMain } from "./command.ts";
import {
  readBinaryManifest,
  readLauncherManifest,
  readUpstreamPin,
} from "./manifests.ts";
import {
  LAUNCHER_PACKAGE,
  PACKAGE_SCOPE,
  TARGETS,
  targetFor,
} from "./targets.ts";
import { binaryVersionPattern } from "./versions.ts";

export function expectedOptionalDependencies(
  version: string,
): Record<string, string> {
  return Object.fromEntries(
    TARGETS.map((target) => [target.packageName, version]),
  );
}

export async function checkVersions(root = "."): Promise<void> {
  const pin = await readUpstreamPin(join(root, "upstream.json"));
  assert.match(pin.version, binaryVersionPattern);
  assert.match(pin.ref, /^[a-f0-9]{40}$/);
  assert.match(PACKAGE_SCOPE, /^@[^/]+$/);
  assert.ok(LAUNCHER_PACKAGE.startsWith(`${PACKAGE_SCOPE}/`));
  assert.equal(
    new Set(TARGETS.map((target) => target.id)).size,
    TARGETS.length,
    "Target ids must be unique",
  );
  const launcher = await readLauncherManifest(
    join(root, "packages/launcher/package.json"),
  );
  assert.equal(launcher.name, LAUNCHER_PACKAGE);
  assert.equal(
    launcher.dependencies,
    undefined,
    "Launcher package.json must not declare runtime dependencies",
  );
  assert.deepEqual(
    launcher.optionalDependencies,
    expectedOptionalDependencies(pin.version),
    `Launcher package.json optionalDependencies must match the supported targets at ${pin.version}`,
  );
  for (const target of TARGETS) {
    assert.equal(target.id, `${target.os}-${target.cpu}`);
    assert.equal(targetFor(target.os, target.cpu).id, target.id);
    assert.equal(target.packageName, `${LAUNCHER_PACKAGE}-${target.id}`);
    const ext = extname(target.binaryName);
    const stem = basename(target.binaryName, ext);
    assert.equal(target.releaseAssetName, `${stem}-${target.id}${ext}`);
    const pkg = await readBinaryManifest(
      join(root, `packages/binaries/${target.id}/package.json`),
    );
    assert.equal(pkg.name, target.packageName);
    assert.equal(pkg.version, pin.version);
    assert.deepEqual(pkg.os, [target.os]);
    assert.deepEqual(pkg.cpu, [target.cpu]);
    assert.equal(pkg.libc, undefined);
  }
  console.log(`Binary packages and launcher pins agree: ${pin.version}`);
}

if (isMain(import.meta)) {
  await checkVersions();
}
