import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Note: upstream-watch.yml imports this module before `npm ci`, so this module
// and its transitive imports must depend only on Node built-ins.

export type UpstreamPin = {
  repository: string;
  ref: string;
  tag: string | null;
  version: string;
};

export type LauncherManifest = {
  name: string;
  version: string;
  private?: unknown;
  dependencies?: unknown;
  optionalDependencies?: Record<string, string>;
};

export type BinaryManifest = {
  name: string;
  version: string;
  os: string[];
  cpu: string[];
  libc?: unknown;
};

export type PackedPackage = {
  name: string;
  version: string;
  filename: string;
  integrity: string;
  shasum: string;
  manifest: Record<string, unknown>;
};

export type NpmPackMetadata = {
  filename: string;
  integrity: string;
  shasum: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string, label: string): unknown {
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

function assertStringArray(
  record: Record<string, unknown>,
  field: string,
  label: string,
): string[] {
  const value = record[field];
  assert.ok(
    Array.isArray(value) &&
      value.every((entry): entry is string => typeof entry === "string"),
    `${label}: expected "${field}" to be an array of strings`,
  );
  return value;
}

function assertStringRecord(
  value: unknown,
  field: string,
  label: string,
): asserts value is Record<string, string> {
  assert.ok(
    isPlainObject(value) &&
      Object.values(value).every((entry) => typeof entry === "string"),
    `${label}: expected "${field}" to be an object mapping strings to strings`,
  );
}

export function parseUpstreamPin(
  text: string,
  label = "upstream.json",
): UpstreamPin {
  const parsed = parseJson(text, label);
  assertObject(parsed, label);
  assertNonEmptyString(parsed, "repository", label);
  assertNonEmptyString(parsed, "ref", label);
  assertNonEmptyString(parsed, "version", label);
  const tag = parsed.tag;
  assert.ok(
    tag === null || typeof tag === "string",
    `${label}: expected "tag" to be a string or null`,
  );
  return parsed as UpstreamPin;
}

export async function readUpstreamPin(
  path = "upstream.json",
): Promise<UpstreamPin> {
  return parseUpstreamPin(await readFile(path, "utf8"), path);
}

export function parseLauncherManifest(
  text: string,
  label = "packages/launcher/package.json",
): LauncherManifest {
  const parsed = parseJson(text, label);
  assertObject(parsed, label);
  assertNonEmptyString(parsed, "name", label);
  assertNonEmptyString(parsed, "version", label);
  if (parsed.optionalDependencies !== undefined) {
    assertStringRecord(
      parsed.optionalDependencies,
      "optionalDependencies",
      label,
    );
  }
  return parsed as LauncherManifest;
}

export async function readLauncherManifest(
  path = "packages/launcher/package.json",
): Promise<LauncherManifest> {
  return parseLauncherManifest(await readFile(path, "utf8"), path);
}

export function parseBinaryManifest(
  text: string,
  label = "binary package.json",
): BinaryManifest {
  const parsed = parseJson(text, label);
  assertObject(parsed, label);
  assertNonEmptyString(parsed, "name", label);
  assertNonEmptyString(parsed, "version", label);
  assertStringArray(parsed, "os", label);
  assertStringArray(parsed, "cpu", label);
  return parsed as BinaryManifest;
}

export async function readBinaryManifest(
  path: string,
): Promise<BinaryManifest> {
  return parseBinaryManifest(await readFile(path, "utf8"), path);
}

export function parsePackedPackages(
  text: string,
  label = "dist/packages.json",
): PackedPackage[] {
  const parsed = parseJson(text, label);
  assert.ok(Array.isArray(parsed), `${label}: expected a JSON array`);
  for (let i = 0; i < parsed.length; i++) {
    const entryLabel = `${label}[${i}]`;
    const entry = parsed[i];
    assertObject(entry, entryLabel);
    assertNonEmptyString(entry, "name", entryLabel);
    assertNonEmptyString(entry, "version", entryLabel);
    assertNonEmptyString(entry, "filename", entryLabel);
    assertNonEmptyString(entry, "integrity", entryLabel);
    assertNonEmptyString(entry, "shasum", entryLabel);
    assertObject(entry.manifest, `${entryLabel}.manifest`);
  }
  return parsed as PackedPackage[];
}

export async function readPackedPackages(
  path = "dist/packages.json",
): Promise<PackedPackage[]> {
  return parsePackedPackages(await readFile(path, "utf8"), path);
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
  const entry = json[packageName] ?? json;
  assertObject(entry, label);
  return entry;
}

export function parseNpmPackOutput(
  output: string,
  packageName: string,
): NpmPackMetadata {
  const label = `npm pack output for ${packageName}`;
  const entry = npmJsonEntry(parseJson(output, label), packageName, label);
  const filename = assertNonEmptyString(entry, "filename", label);
  const integrity = assertNonEmptyString(entry, "integrity", label);
  const shasum = assertNonEmptyString(entry, "shasum", label);
  return { filename, integrity, shasum };
}
