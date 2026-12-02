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
  const meta = await read("packages/binaries/meta/package.json");
  assert.equal(meta.version, pin.version);
  assert.equal(Object.keys(meta.optionalDependencies).length, targets.length);
  for (const target of targets) {
    const pkg = await read(`packages/binaries/${target}/package.json`);
    assert.equal(pkg.name, `@deerdaily/bot-api-${target}`);
    assert.equal(pkg.version, pin.version);
    assert.equal(meta.optionalDependencies[pkg.name], pin.version);
    const [os, cpu, libc] = target.split("-");
    assert.deepEqual(pkg.os, [os]);
    assert.deepEqual(pkg.cpu, [cpu]);
    assert.deepEqual(pkg.libc, os === "linux" ? [libc ?? "glibc"] : undefined);
  }
  const launcher = await read("packages/launcher/package.json");
  assert.equal(launcher.name, "@deerdaily/bot-api");
  assert.equal(
    launcher.dependencies?.["@deerdaily/bot-api-binaries"],
    pin.version,
    `Launcher package.json must pin @deerdaily/bot-api-binaries@${pin.version}`,
  );
  const binarySource = await readFile(
    join(root, "packages/launcher/src/binary.ts"),
    "utf8",
  );
  assert.ok(
    binarySource.includes('from "@deerdaily/bot-api-binaries"'),
    'Launcher source is missing the expected import: from "@deerdaily/bot-api-binaries"',
  );
  console.log(`Binary packages and launcher pin agree: ${pin.version}`);
}
if (isMain(import.meta.url)) await checkVersions();
