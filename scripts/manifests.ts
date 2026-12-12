import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LAUNCHER_PACKAGE, TARGETS, type TargetInfo } from "./targets.ts";
import { parseUpstreamVersion, versionParts } from "./versions.ts";

// Note: upstream-watch.yml and stage-binaries.ts import this module before
// `npm ci`, so this module and its transitive imports must depend only on Node
// built-ins.

export const UPSTREAM_REPOSITORY = "tdlib/telegram-bot-api";
export const REPOSITORY_URL =
  "git+https://github.com/DeerDaily/prebuilt-tg-bot-api.git";

export type UpstreamPin = {
  repository: typeof UPSTREAM_REPOSITORY;
  ref: string;
  tag: string | null;
  version: string;
};

export type SourceLauncherManifest = Record<string, unknown> & {
  name: typeof LAUNCHER_PACKAGE;
  version: string;
  private: true;
  dependencies?: undefined;
  optionalDependencies?: undefined;
  scripts?: undefined;
};

export type BuiltLauncherManifest = Record<string, unknown> & {
  name: typeof LAUNCHER_PACKAGE;
  version: string;
  private?: undefined;
  dependencies?: undefined;
  optionalDependencies: Readonly<Record<TargetInfo["packageName"], string>>;
  scripts?: undefined;
};

export type BinaryManifest = {
  name: TargetInfo["packageName"];
  version: string;
  description: string;
  license: string;
  files: ["bin", "LICENSES"];
  repository: { type: "git"; url: typeof REPOSITORY_URL };
  os: [TargetInfo["os"]];
  cpu: [TargetInfo["cpu"]];
};

export type PackageManifest = Record<string, unknown> & {
  name: string;
  version: string;
};

export type PackedPackage = {
  name: string;
  version: string;
  filename: string;
  integrity: string;
  shasum: string;
  manifest: PackageManifest;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new Error(`Invalid JSON in ${label}`, { cause });
  }
}

function assertObject(
  value: unknown,
  label: string,
): asserts value is Record<string, unknown> {
  assert.ok(isPlainObject(value), `${label}: expected a JSON object`);
}

function assertNonEmptyString(
  record: Record<string, unknown>,
  field: string,
  label: string,
): string {
  const value = record[field];
  assert.ok(
    typeof value === "string" && value.length > 0,
    `${label}: expected "${field}" to be a non-empty string`,
  );
  return value;
}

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
    const parsedTag = parseUpstreamVersion(tag);
    assert.ok(parsedTag, "Unexpected upstream release tag");
    assert.deepEqual(
      parsedTag.base,
      parsed.base,
      "Upstream tag does not match the binary version",
    );
  }
}

/** Independently verify exact optionalDependencies pins without calling the generator. */
export function assertExactBinaryPins(
  optionalDependencies: Record<string, string> | undefined,
  expectedVersion: string,
  label = "launcher optionalDependencies",
): void {
  versionParts(expectedVersion);
  assert.ok(
    isPlainObject(optionalDependencies),
    `${label}: expected optionalDependencies object`,
  );
  const expectedNames = TARGETS.map((target) => target.packageName).sort();
  const actualNames = Object.keys(optionalDependencies).sort();
  assert.deepEqual(
    actualNames,
    expectedNames,
    `${label}: keys must match TARGETS in packages/launcher/src/targets.ts`,
  );
  for (const name of expectedNames) {
    assert.equal(
      optionalDependencies[name],
      expectedVersion,
      `${label}: ${name} must pin exact version ${expectedVersion}`,
    );
  }
}

export function binaryManifest(
  target: TargetInfo,
  version: string,
): BinaryManifest {
  versionParts(version);
  return {
    name: target.packageName,
    version,
    description: "Prebuilt official Telegram Bot API server",
    license:
      target.os === "linux"
        ? "BSL-1.0 AND Apache-2.0 AND Zlib AND MIT AND GPL-3.0-or-later WITH GCC-exception-3.1"
        : "MIT AND BSL-1.0 AND Apache-2.0 AND Zlib",
    files: ["bin", "LICENSES"],
    repository: { type: "git", url: REPOSITORY_URL },
    os: [target.os],
    cpu: [target.cpu],
  };
}

export async function writeBinaryManifest(
  directory: string,
  target: TargetInfo,
  version: string,
): Promise<BinaryManifest> {
  const manifest = binaryManifest(target, version);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

export function parseUpstreamPin(
  text: string,
  label = "upstream.json",
): UpstreamPin {
  const parsed = parseJson(text, label);
  assertObject(parsed, label);
  assert.equal(
    parsed.repository,
    UPSTREAM_REPOSITORY,
    `${label}: expected repository to be ${UPSTREAM_REPOSITORY}`,
  );
  const ref = assertNonEmptyString(parsed, "ref", label);
  const version = assertNonEmptyString(parsed, "version", label);
  const tag = parsed.tag;
  assert.ok(
    tag === null || typeof tag === "string",
    `${label}: expected "tag" to be a string or null`,
  );
  validatePin(ref, version, tag);
  return parsed as UpstreamPin;
}

export async function readUpstreamPin(
  path = "upstream.json",
): Promise<UpstreamPin> {
  return parseUpstreamPin(await readFile(path, "utf8"), path);
}

export async function readPackageManifest(
  path: string,
): Promise<PackageManifest> {
  const parsed = parseJson(await readFile(path, "utf8"), path);
  assertObject(parsed, path);
  assertNonEmptyString(parsed, "name", path);
  assertNonEmptyString(parsed, "version", path);
  return parsed as PackageManifest;
}

async function readLauncherBase(path: string): Promise<PackageManifest> {
  const manifest = await readPackageManifest(path);
  assert.equal(manifest.name, LAUNCHER_PACKAGE, `${path}: unexpected name`);
  versionParts(manifest.version);
  assert.equal(
    manifest.dependencies,
    undefined,
    `${path}: launcher must not declare runtime dependencies`,
  );
  assert.ok(
    !("scripts" in manifest),
    `${path}: launcher must not declare scripts`,
  );
  return manifest;
}

export async function readSourceLauncherManifest(
  path = "packages/launcher/package.json",
): Promise<SourceLauncherManifest> {
  const manifest = await readLauncherBase(path);
  assert.equal(
    manifest.private,
    true,
    `${path}: source launcher manifest must stay private: true (scripts/build-npm.ts generates the publishable manifest)`,
  );
  assert.equal(
    manifest.optionalDependencies,
    undefined,
    `${path}: omit optionalDependencies from the source manifest; scripts/build-npm.ts derives them from upstream.json and packages/launcher/src/targets.ts`,
  );
  return manifest as SourceLauncherManifest;
}

export async function readBuiltLauncherManifest(
  path = "dist/npm-launcher/package.json",
  expected?: { version: string; binaryVersion: string },
): Promise<BuiltLauncherManifest> {
  const manifest = await readLauncherBase(path);
  assert.equal(
    manifest.private,
    undefined,
    `${path}: built launcher manifest must not be marked private`,
  );
  const optional = manifest.optionalDependencies;
  assert.ok(
    isPlainObject(optional) &&
      Object.values(optional).every((entry) => typeof entry === "string"),
    `${path}: expected "optionalDependencies" to map package names to versions`,
  );
  const pins = optional as Record<string, string>;
  if (expected) {
    assert.equal(
      manifest.version,
      expected.version,
      `${path}: version must match packages/launcher/package.json (${expected.version})`,
    );
    assertExactBinaryPins(pins, expected.binaryVersion, path);
  } else {
    const pinVersion = Object.values(pins)[0];
    assert.ok(pinVersion !== undefined, `${path}: empty optionalDependencies`);
    assertExactBinaryPins(pins, pinVersion, path);
  }
  return manifest as BuiltLauncherManifest;
}

export async function readPackedPackages(
  path = "dist/packages.json",
): Promise<PackedPackage[]> {
  const parsed = parseJson(await readFile(path, "utf8"), path);
  assert.ok(Array.isArray(parsed), `${path}: expected a JSON array`);
  for (let i = 0; i < parsed.length; i++) {
    const entryLabel = `${path}[${i}]`;
    const entry: unknown = parsed[i];
    assertObject(entry, entryLabel);
    const name = assertNonEmptyString(entry, "name", entryLabel);
    const version = assertNonEmptyString(entry, "version", entryLabel);
    assertNonEmptyString(entry, "filename", entryLabel);
    assertNonEmptyString(entry, "integrity", entryLabel);
    assertNonEmptyString(entry, "shasum", entryLabel);
    assertObject(entry.manifest, `${entryLabel}.manifest`);
    assert.equal(
      entry.manifest.name,
      name,
      `${entryLabel}.manifest: package name mismatch`,
    );
    assert.equal(
      entry.manifest.version,
      version,
      `${entryLabel}.manifest: package version mismatch`,
    );
  }
  return parsed as PackedPackage[];
}

/**
 * Unwraps npm `--json` output, which in npm 11.19+/12 is keyed by package name
 * (`{ [name]: { ... } }`) and may also appear unwrapped (`{ ... }`).
 */
export function npmJsonEntry(
  json: unknown,
  packageName: string,
  label = `npm output for ${packageName}`,
): Record<string, unknown> {
  assertObject(json, label);
  const entry = packageName in json ? json[packageName] : json;
  assertObject(entry, label);
  return entry;
}

export function parseNpmPackOutput(
  output: string,
  expected: Pick<PackageManifest, "name" | "version">,
): { filename: string; integrity: string; shasum: string } {
  const label = `npm pack output for ${expected.name}`;
  const entry = npmJsonEntry(parseJson(output, label), expected.name, label);
  assert.equal(entry.name, expected.name, `${label}: package name mismatch`);
  assert.equal(
    entry.version,
    expected.version,
    `${label}: package version mismatch`,
  );
  return {
    filename: assertNonEmptyString(entry, "filename", label),
    integrity: assertNonEmptyString(entry, "integrity", label),
    shasum: assertNonEmptyString(entry, "shasum", label),
  };
}
