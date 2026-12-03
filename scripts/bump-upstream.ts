import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { checkVersions } from "./check-versions.ts";
import { isMain } from "./command.ts";
import { targets } from "./targets.ts";
import { validateVersionAdvance, versionParts } from "./versions.ts";

export function validatePin(
  ref: string,
  version: string,
  tag: string | null,
): void {
  assert.match(
    ref,
    /^[a-f0-9]{40}$/,
    "Use an immutable 40-character upstream commit SHA",
  );
  const parsed = versionParts(version);
  if (tag !== null) {
    assert.match(
      tag,
      /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/,
      "Unexpected upstream release tag",
    );
    const parts = tag.replace(/^v/, "").split(".").map(BigInt);
    if (parts.length === 2) parts.push(0n);
    assert.deepEqual(
      parts,
      parsed.base,
      "Upstream tag does not match the binary version",
    );
  }
}

export async function bump(
  ref: string,
  version: string,
  tag: string | null = null,
  root = ".",
): Promise<void> {
  validatePin(ref, version, tag);
  // Validate even a no-op: a partially edited checkout is not a completed bump.
  await checkVersions(root);
  const original = new Map<string, string>();
  const updates = new Map<string, string>();
  const readText = async (path: string) => {
    const text = await fs.readFile(join(root, path), "utf8");
    original.set(path, text);
    return text;
  };
  const read = async (path: string) => JSON.parse(await readText(path));
  const update = (path: string, value: unknown) =>
    updates.set(path, `${JSON.stringify(value, null, 2)}\n`);
  const pin = await read("upstream.json");
  if (pin.ref === ref && pin.version === version && pin.tag === tag) return;
  validateVersionAdvance(pin.version, version);
  const launcher = await read("packages/launcher/package.json");
  assert.equal(
    Object.keys(launcher.optionalDependencies ?? {}).length,
    targets.length,
    "Launcher package.json optionalDependencies must match the supported targets",
  );
  for (const target of targets) {
    const name = `@deerdaily/bot-api-${target}`;
    assert.equal(
      launcher.optionalDependencies?.[name],
      pin.version,
      `Launcher package.json does not contain the old ${name} pin`,
    );
    const path = `packages/binaries/${target}/package.json`;
    const manifest = await read(path);
    manifest.version = version;
    update(path, manifest);
    launcher.optionalDependencies[name] = version;
  }
  const parsed = versionParts(launcher.version);
  assert.equal(
    parsed.build,
    undefined,
    "Review the launcher prerelease version manually",
  );
  const [major, minor, patch] = parsed.base;
  launcher.version = `${major}.${minor}.${patch + 1n}`;
  update("packages/launcher/package.json", launcher);
  // Read and validate everything first. Write the completion marker last, and
  // roll back ordinary write failures instead of leaving a half-bumped checkout.
  update("upstream.json", { ...pin, ref, version, tag });
  const touched: string[] = [];
  try {
    for (const [path, contents] of updates) {
      touched.push(path);
      await fs.writeFile(join(root, path), contents, "utf8");
    }
  } catch (error) {
    const failures = [error];
    for (const path of touched.reverse()) {
      try {
        const contents = original.get(path);
        assert.ok(contents !== undefined);
        await fs.writeFile(join(root, path), contents, "utf8");
      } catch (rollback) {
        failures.push(rollback);
      }
    }
    throw new AggregateError(
      failures,
      "Version bump failed; restore any reported write failures before retrying",
    );
  }
  console.log(`Pinned ${version} at ${ref}; launcher ${launcher.version}.`);
}
if (isMain(import.meta.url)) {
  const [ref, version, tag] = process.argv.slice(2);
  await bump(ref, version, tag ?? null);
}
