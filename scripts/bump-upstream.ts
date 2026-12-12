import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { checkVersions } from "./check-versions.ts";
import { isMain } from "./command.ts";
import { validatePin } from "./manifests.ts";
import { validateVersionAdvance, versionParts } from "./versions.ts";

export async function bump(
  ref: string,
  version: string,
  tag: string | null = null,
  root = ".",
): Promise<void> {
  validatePin(ref, version, tag);
  // Validate even a no-op: a corrupted checkout is not a completed bump.
  const { pin, launcher } = await checkVersions(root);
  if (pin.ref === ref && pin.version === version && pin.tag === tag) return;
  validateVersionAdvance(pin.version, version);

  const parsed = versionParts(launcher.version);
  assert.equal(
    parsed.build,
    undefined,
    "Review the launcher prerelease version manually",
  );
  const [major, minor, patch] = parsed.base;
  const nextLauncherVersion = `${major}.${minor}.${patch + 1n}`;
  versionParts(nextLauncherVersion);
  const launcherPath = join(root, "packages/launcher/package.json");
  const pinPath = join(root, "upstream.json");
  const originalLauncher = await fs.readFile(launcherPath, "utf8");
  const originalPin = await fs.readFile(pinPath, "utf8");

  const nextLauncher = `${JSON.stringify({ ...launcher, version: nextLauncherVersion }, null, 2)}\n`;
  const nextPin = `${JSON.stringify({ ...pin, ref, version, tag }, null, 2)}\n`;

  // Write the upstream pin last; roll back launcher on any write failure.
  const written: Array<[string, string]> = [];
  try {
    written.push([launcherPath, originalLauncher]);
    await fs.writeFile(launcherPath, nextLauncher, "utf8");
    written.push([pinPath, originalPin]);
    await fs.writeFile(pinPath, nextPin, "utf8");
  } catch (error) {
    const failures: unknown[] = [error];
    for (const [path, contents] of written.reverse()) {
      try {
        await fs.writeFile(path, contents, "utf8");
      } catch (rollback) {
        failures.push(rollback);
      }
    }
    throw new AggregateError(
      failures,
      "Version bump failed; restore any reported write failures before retrying",
    );
  }
  console.log(`Pinned ${version} at ${ref}; launcher ${nextLauncherVersion}.`);
}

if (isMain(import.meta)) {
  const [ref, version, tag] = process.argv.slice(2);
  assert.ok(
    ref && version,
    "Usage: node scripts/bump-upstream.ts <commit-sha> <version> [tag]",
  );
  await bump(ref, version, tag ?? null);
}
