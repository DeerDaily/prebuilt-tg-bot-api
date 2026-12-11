import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { isMain } from "./command.ts";
import { LAUNCHER_PACKAGE, PACKAGE_SCOPE, TARGETS } from "./targets.ts";
import { binaryVersionPattern } from "./versions.ts";

export async function checkVersions(root = "."): Promise<void> {
  const read = async (path: string) =>
    JSON.parse(await readFile(join(root, path), "utf8"));
  const pin = await read("upstream.json");
  assert.match(pin.version, binaryVersionPattern);
  assert.match(pin.ref, /^[a-f0-9]{40}$/);
  assert.match(PACKAGE_SCOPE, /^@[^/]+$/);
  assert.ok(LAUNCHER_PACKAGE.startsWith(`${PACKAGE_SCOPE}/`));
  assert.equal(
    new Set(TARGETS.map((target) => target.id)).size,
    TARGETS.length,
    "Target ids must be unique",
  );
  const launcher = await read("packages/launcher/package.json");
  assert.equal(launcher.name, LAUNCHER_PACKAGE);
  assert.equal(
    launcher.dependencies,
    undefined,
    "Launcher package.json must not declare runtime dependencies",
  );
  assert.ok(
    launcher.optionalDependencies &&
      typeof launcher.optionalDependencies === "object",
    "Launcher package.json must declare optionalDependencies",
  );
  assert.deepEqual(
    new Set(Object.keys(launcher.optionalDependencies)),
    new Set(TARGETS.map((target) => target.packageName)),
    "Launcher package.json optionalDependencies must match the supported targets",
  );
  for (const target of TARGETS) {
    assert.equal(target.id, `${target.os}-${target.cpu}`);
    assert.equal(target.packageName, `${LAUNCHER_PACKAGE}-${target.id}`);
    const ext = extname(target.binaryName);
    const stem = basename(target.binaryName, ext);
    assert.equal(target.releaseAssetName, `${stem}-${target.id}${ext}`);
    const pkg = await read(`packages/binaries/${target.id}/package.json`);
    assert.equal(pkg.name, target.packageName);
    assert.equal(pkg.version, pin.version);
    assert.equal(
      launcher.optionalDependencies[pkg.name],
      pin.version,
      `Launcher package.json must pin ${pkg.name}@${pin.version}`,
    );
    assert.deepEqual(pkg.os, [target.os]);
    assert.deepEqual(pkg.cpu, [target.cpu]);
    assert.equal(pkg.libc, undefined);
  }
  console.log(`Binary packages and launcher pins agree: ${pin.version}`);
}
if (isMain(import.meta.url)) await checkVersions();
