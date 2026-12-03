import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isMain } from "./command.ts";
import { targets } from "./targets.ts";
import { binaryVersionPattern } from "./versions.ts";

export async function checkVersions(root = "."): Promise<void> {
  const read = async (path: string) =>
    JSON.parse(await readFile(join(root, path), "utf8"));
  const pin = await read("upstream.json");
  assert.match(pin.version, binaryVersionPattern);
  assert.match(pin.ref, /^[a-f0-9]{40}$/);
  const launcher = await read("packages/launcher/package.json");
  assert.equal(launcher.name, "@deerdaily/bot-api");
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
  assert.equal(
    Object.keys(launcher.optionalDependencies).length,
    targets.length,
  );
  for (const target of targets) {
    const pkg = await read(`packages/binaries/${target}/package.json`);
    assert.equal(pkg.name, `@deerdaily/bot-api-${target}`);
    assert.equal(pkg.version, pin.version);
    assert.equal(
      launcher.optionalDependencies[pkg.name],
      pin.version,
      `Launcher package.json must pin ${pkg.name}@${pin.version}`,
    );
    const [os, cpu] = target.split("-");
    assert.deepEqual(pkg.os, [os]);
    assert.deepEqual(pkg.cpu, [cpu]);
    assert.equal(pkg.libc, undefined);
  }
  const binarySource = await readFile(
    join(root, "packages/launcher/src/binary.ts"),
    "utf8",
  );
  assert.ok(
    binarySource.includes("@deerdaily/bot-api-"),
    "Launcher binary resolver is missing the @deerdaily/bot-api- package prefix",
  );
  console.log(`Binary packages and launcher pins agree: ${pin.version}`);
}
if (isMain(import.meta.url)) await checkVersions();
