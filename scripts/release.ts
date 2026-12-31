import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { gzipSync } from "node:zlib";
import { type CommandOptions, command } from "./command.ts";
import {
  npmJsonEntry,
  type PackedPackage,
  parseJson,
  parseNpmPackOutput,
  readPackageManifest,
} from "./manifests.ts";
import { TARGETS } from "./targets.ts";
import { binaryVersionPattern, versionParts } from "./versions.ts";

export const repository = "DeerDaily/prebuilt-tg-bot-api";
export const registry = "https://registry.npmjs.org";
export const STAGE_SUMMARY_PATH = "dist/stage-summary.md";
export const PACKAGES_DIR = "dist/packages";

export type CommandRunner = (
  program: string,
  args: string[],
  options?: CommandOptions,
) => Promise<string>;

export type PackageRecord = Omit<PackedPackage, "manifest">;

export interface PublicVersion {
  name: string;
  version: string;
  dist: { integrity: string };
}

export type LookupResult =
  | { status: "absent" }
  | { status: "live"; data: PublicVersion };

export type StageWriter = (
  tarballPath: string,
  pkg: Pick<PackageRecord, "version">,
) => Promise<string>;

export type StageMode =
  | { readonly dryRun: true; readonly stage?: never }
  | { readonly dryRun: false; readonly stage: StageWriter };

export type StageOutcome =
  | { pkg: PackageRecord; status: "staged"; stageId: string }
  | { pkg: PackageRecord; status: "live"; detail: string }
  | { pkg: PackageRecord; status: "dry-run"; detail: string }
  | {
      pkg: PackageRecord;
      status: "pending-conflict" | "error";
      detail: string;
      error: Error;
    };

export type AbsentStageOutcome = Exclude<StageOutcome, { status: "live" }>;

export interface GitHubReleaseAsset {
  name: string;
  digest?: string | null;
}

export interface GitHubRelease {
  id: number;
  tag_name: string;
  target_commitish: string;
  draft: boolean;
  html_url?: string;
  assets: readonly GitHubReleaseAsset[];
}

export function distTagFor(version: string): "latest" | "build" {
  assert.match(
    version,
    binaryVersionPattern,
    `Invalid package version: ${version}`,
  );
  return version.includes("-") ? "build" : "latest";
}

export function hashes(bytes: Uint8Array): {
  integrity: string;
  shasum: string;
} {
  return {
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    shasum: createHash("sha1").update(bytes).digest("hex"),
  };
}

export function verifyTarball(
  pkg: Pick<PackageRecord, "name" | "version" | "integrity" | "shasum">,
  bytes: Uint8Array,
): void {
  assert.deepEqual(
    hashes(bytes),
    { integrity: pkg.integrity, shasum: pkg.shasum },
    `Tarball changed: ${pkg.name}@${pkg.version}`,
  );
}

export function stageReceipt(
  output: string,
  pkg: Pick<PackageRecord, "name" | "version" | "integrity" | "shasum">,
): string {
  const label = `npm stage output for ${pkg.name}`;
  const receipt = npmJsonEntry(parseJson(output, label), pkg.name, label);
  assert.equal(receipt.name, pkg.name);
  assert.equal(receipt.version, pkg.version);
  assert.equal(receipt.integrity, pkg.integrity);
  assert.equal(receipt.shasum, pkg.shasum);
  assert.ok(
    typeof receipt.stageId === "string",
    `${label}: expected "stageId" to be a string`,
  );
  assert.match(
    receipt.stageId,
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,
  );
  return receipt.stageId;
}

/**
 * Look up a specific package version on npm, distinguishing confirmed-absent
 * (HTTP 404) from live (HTTP 200) and registry/network errors (thrown).
 */
export async function lookupPublicVersion(
  pkg: Pick<PackageRecord, "name" | "version">,
  fetchImpl: typeof fetch = fetch,
): Promise<LookupResult> {
  const response = await fetchImpl(
    `${registry}/${encodeURIComponent(pkg.name)}/${encodeURIComponent(
      pkg.version,
    )}`,
  );
  if (response.status === 404) return { status: "absent" };
  if (response.status !== 200) {
    throw new Error(
      `Registry lookup failed for ${pkg.name}@${pkg.version}: HTTP ${response.status}`,
    );
  }
  const body = (await response.json()) as {
    name?: unknown;
    version?: unknown;
    dist?: { integrity?: unknown };
  };
  assert.equal(body.name, pkg.name);
  assert.equal(body.version, pkg.version);
  assert.ok(
    typeof body.dist?.integrity === "string" && body.dist.integrity.length > 0,
    `Registry metadata for ${pkg.name}@${pkg.version} is missing dist.integrity`,
  );
  return { status: "live", data: body as PublicVersion };
}

export function isPendingStageConflict(error: unknown): boolean {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    if (current instanceof Error) {
      parts.push(current.message);
      current = current.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return /\bE409\b|\bHTTP\s+409\b|\bstatus(?:\s+code)?\s*[:=]?\s*409\b|already\s+(?:staged|reserved)|pending\s+stage|staged\s+(?:package|version)\s+.*conflict/i.test(
    parts.join("\n"),
  );
}

function formatPendingStageConflict(
  pkg: Pick<PackageRecord, "name" | "version">,
  runUrl?: string,
): string {
  const runNote = runUrl ? ` (run: ${runUrl})` : "";
  return `Pending stage conflict for ${pkg.name}@${pkg.version}${runNote}: this version is already reserved by an unapproved stage on npm. Review and approve or reject it in npmjs.com Staged Packages.`;
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export async function checkPinnedBinariesLive(
  version: string,
  lookup: (
    pkg: Pick<PackageRecord, "name" | "version">,
  ) => Promise<LookupResult> = lookupPublicVersion,
): Promise<string[]> {
  assert.match(version, binaryVersionPattern);
  const missing: string[] = [];
  for (const target of TARGETS) {
    const result = await lookup({ name: target.packageName, version });
    if (result.status === "absent") {
      missing.push(`${target.packageName}@${version}`);
    }
  }
  return missing;
}

export function readStagedTarball(
  pkg: Pick<PackageRecord, "filename">,
  packagesDir = PACKAGES_DIR,
): Promise<Uint8Array> {
  return readFile(join(packagesDir, pkg.filename));
}

export function createNpmStageWriter(
  run: CommandRunner = command,
): StageWriter {
  return (tarballPath, pkg) =>
    run("npm", [
      "stage",
      "publish",
      tarballPath,
      "--registry",
      registry,
      "--access",
      "public",
      "--provenance",
      "--ignore-scripts",
      "--tag",
      distTagFor(pkg.version),
      "--json",
    ]);
}

export function createStageMode(
  dryRun: boolean,
  run: CommandRunner = command,
): StageMode {
  return dryRun
    ? { dryRun: true }
    : { dryRun: false, stage: createNpmStageWriter(run) };
}

/**
 * Stage one confirmed-absent package, or record its dry-run action without a
 * writer. Verifies tarball bytes immediately before writing and classifies
 * pending-stage conflicts ONLY around the stage writer call itself.
 */
export async function stageAbsentPackage(
  pkg: PackageRecord,
  io: StageMode & {
    runUrl?: string;
    packagesDir?: string;
    readTarball?: (pkg: PackageRecord) => Promise<Uint8Array>;
  },
): Promise<AbsentStageOutcome> {
  if (io.dryRun) {
    return {
      pkg,
      status: "dry-run",
      detail: `would stage (--tag ${distTagFor(pkg.version)})`,
    };
  }
  const tarballPath = join(io.packagesDir ?? PACKAGES_DIR, pkg.filename);
  const readTarball = io.readTarball ?? (() => readFile(tarballPath));
  try {
    verifyTarball(pkg, await readTarball(pkg));
    let output: string;
    try {
      output = await io.stage(tarballPath, pkg);
    } catch (cause) {
      if (isPendingStageConflict(cause)) {
        const message = formatPendingStageConflict(pkg, io.runUrl);
        return {
          pkg,
          status: "pending-conflict",
          detail: message,
          error: new Error(message, { cause }),
        };
      }
      throw cause;
    }
    const stageId = stageReceipt(output, pkg);
    return { pkg, status: "staged", stageId };
  } catch (cause) {
    const base = asError(cause);
    const error = new Error(
      `Failed to stage ${pkg.name}@${pkg.version}: ${base.message}`,
      { cause },
    );
    return { pkg, status: "error", detail: error.message, error };
  }
}

export type BinaryBatchIo = StageMode & {
  runUrl?: string;
  packagesDir?: string;
  lookup?: (
    pkg: Pick<PackageRecord, "name" | "version">,
  ) => Promise<LookupResult>;
  readTarball?: (pkg: PackageRecord) => Promise<Uint8Array>;
  writeSummary?: (
    outcomes: StageOutcome[],
    notes?: string[],
  ) => void | Promise<void>;
};

export async function stageBinaryBatch(
  packages: readonly PackageRecord[],
  expectedVersion: string,
  io: BinaryBatchIo,
): Promise<StageOutcome[]> {
  distTagFor(expectedVersion);
  const expectedPairs = TARGETS.map(
    (target) => `${target.packageName}@${expectedVersion}`,
  ).sort();
  assert.deepEqual(
    packages.map((pkg) => `${pkg.name}@${pkg.version}`).sort(),
    expectedPairs,
    `Binary batch must contain exactly one package per supported target at ${expectedVersion}`,
  );

  const readTarball =
    io.readTarball ?? ((item) => readStagedTarball(item, io.packagesDir));
  for (const pkg of packages) {
    verifyTarball(pkg, await readTarball(pkg));
  }

  const lookup = io.lookup ?? lookupPublicVersion;
  const outcomes: StageOutcome[] = [];
  const record = async (outcome: StageOutcome, notes?: string[]) => {
    outcomes.push(outcome);
    await io.writeSummary?.([...outcomes], notes);
  };
  const fail = async (
    outcome: Extract<StageOutcome, { error: Error }>,
  ): Promise<Error> => {
    await record(outcome, [
      `Staging stopped: ${outcome.error.message}`,
      "Skipped GitHub draft release updates because not all packages were staged/verified.",
    ]);
    return outcome.error;
  };

  for (const pkg of packages) {
    let existing: LookupResult;
    try {
      existing = await lookup(pkg);
    } catch (cause) {
      const error = asError(cause);
      throw await fail({ pkg, status: "error", detail: error.message, error });
    }
    if (existing.status === "live") {
      if (existing.data.dist.integrity === pkg.integrity) {
        await record({
          pkg,
          status: "live",
          detail: "already live on npm (matching integrity)",
        });
        continue;
      }
      const error = new Error(
        `${pkg.name}@${pkg.version} is already live on npm with different bytes; use a new version`,
      );
      throw await fail({ pkg, status: "error", detail: error.message, error });
    }
    const outcome = await stageAbsentPackage(pkg, io);
    if (outcome.status === "error" || outcome.status === "pending-conflict") {
      throw await fail(outcome);
    }
    await record(outcome);
  }
  return outcomes;
}

export function formatStageSummary(options: {
  title: string;
  commit: string;
  dryRun: boolean;
  outcomes: StageOutcome[];
  notes?: string[];
}): string {
  const lines = [
    `## ${options.title}${options.dryRun ? " (dry run)" : ""}`,
    "",
    `Commit: \`${options.commit}\``,
    "",
  ];
  if (options.outcomes.length > 0) {
    lines.push(
      "| Package | Version | Tag | Status | Stage ID | Tarball SHA-512 Integrity |",
      "| --- | --- | --- | --- | --- | --- |",
      ...options.outcomes.map((outcome) => {
        const tag = distTagFor(outcome.pkg.version);
        const statusText =
          outcome.status === "staged"
            ? outcome.status
            : `${outcome.status}: ${outcome.detail}`;
        const stageCell =
          outcome.status === "staged" ? `\`${outcome.stageId}\`` : "-";
        return `| \`${outcome.pkg.name}\` | \`${outcome.pkg.version}\` | \`${tag}\` | ${statusText} | ${stageCell} | \`${outcome.pkg.integrity}\` |`;
      }),
      "",
    );
  }
  for (const note of options.notes ?? []) {
    lines.push(note, "");
  }
  if (options.outcomes.some((outcome) => outcome.status === "staged")) {
    lines.push(
      "Approve staged packages via npmjs.com **Staged Packages** (batch approval with 2FA) or `npm stage approve <stage-id>`.",
      "",
    );
  }
  return lines.join("\n");
}

export async function writeStageSummary(
  options: Parameters<typeof formatStageSummary>[0],
  path = STAGE_SUMMARY_PATH,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, formatStageSummary(options), "utf8");
}

export async function packPackage(
  directory: string,
  destination: string,
  run: CommandRunner = command,
): Promise<PackedPackage> {
  const resolvedDir = resolve(directory);
  const manifest = await readPackageManifest(join(resolvedDir, "package.json"));
  assert.ok(
    !("scripts" in manifest),
    `Package ${manifest.name} must not declare scripts; keep published packages script-free`,
  );
  const output = await run(
    "npm",
    [
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      resolve(destination),
    ],
    { cwd: resolvedDir },
  );
  const info = parseNpmPackOutput(output, manifest);
  return {
    name: manifest.name,
    version: manifest.version,
    filename: info.filename,
    integrity: info.integrity,
    shasum: info.shasum,
    manifest,
  };
}

export function planDraftRelease(
  existing: GitHubRelease | undefined,
  expected: { tag: string; commit: string; assets: Record<string, string> },
): { action: "create" | "reuse-draft"; missingAssets: string[] } {
  const expectedNames = Object.keys(expected.assets).sort();
  if (!existing) {
    return { action: "create", missingAssets: expectedNames };
  }
  if (!existing.draft) {
    throw new Error(
      `GitHub Release ${expected.tag} is already published; refusing to modify a published release`,
    );
  }
  if (existing.target_commitish !== expected.commit) {
    throw new Error(
      `Conflicting draft release ${expected.tag} targets commit ${existing.target_commitish} instead of ${expected.commit}; refusing to overwrite`,
    );
  }
  const present = new Set<string>();
  for (const asset of existing.assets) {
    const expectedDigest = expected.assets[asset.name];
    if (!expectedDigest) {
      throw new Error(
        `Conflicting draft release ${expected.tag} contains unexpected asset ${asset.name}; refusing to overwrite`,
      );
    }
    if (asset.digest !== `sha256:${expectedDigest}`) {
      throw new Error(
        `Conflicting draft release ${expected.tag} has different bytes for ${asset.name}; refusing to overwrite`,
      );
    }
    present.add(asset.name);
  }
  const missingAssets = expectedNames.filter((name) => !present.has(name));
  return { action: "reuse-draft", missingAssets };
}

function writeTarHeader(
  name: string,
  size: number,
  typeflag: "0" | "5",
): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  assert.ok(
    nameBytes.length > 0 && nameBytes.length <= 100,
    `Tar entry name must be 1..100 UTF-8 bytes: ${name}`,
  );
  const header = new Uint8Array(512);
  const writeAscii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) {
      header[offset + i] = value.charCodeAt(i);
    }
  };
  header.set(nameBytes, 0);
  writeAscii(100, typeflag === "5" ? "0000755\0" : "0000644\0");
  writeAscii(108, "0000000\0");
  writeAscii(116, "0000000\0");
  writeAscii(124, `${size.toString(8).padStart(11, "0")}\0`);
  writeAscii(136, "00000000000\0");
  writeAscii(148, "        ");
  writeAscii(156, typeflag);
  writeAscii(257, "ustar\0");
  writeAscii(263, "00");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeAscii(148, `${checksum.toString(8).padStart(6, "0")}\0 `);
  return header;
}

/**
 * Create a byte-for-byte deterministic POSIX ustar .tar.gz archive from flat
 * entries so retries on the same commit always produce the same SHA-256 digest.
 */
export function createDeterministicTarGz(
  directoryName: string,
  files: Record<string, Uint8Array>,
): Uint8Array {
  assert.match(directoryName, /^[a-zA-Z0-9._-]+$/);
  const chunks: Uint8Array[] = [writeTarHeader(`${directoryName}/`, 0, "5")];
  const entries = Object.entries(files).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [filename, data] of entries) {
    assert.match(filename, /^[a-zA-Z0-9._-]+$/);
    chunks.push(
      writeTarHeader(`${directoryName}/${filename}`, data.byteLength, "0"),
    );
    chunks.push(data);
    const remainder = data.byteLength % 512;
    if (remainder !== 0) {
      chunks.push(new Uint8Array(512 - remainder));
    }
  }
  chunks.push(new Uint8Array(1024));
  const gz = new Uint8Array(gzipSync(Buffer.concat(chunks)));
  // Normalize gzip header mtime (bytes 4..7) and OS byte (byte 9 = Unix) for
  // cross-run and cross-OS determinism.
  gz.fill(0, 4, 8);
  gz[9] = 3;
  return gz;
}

export function assertMainReleaseContext(
  dryRun: boolean,
  env: NodeJS.ProcessEnv = process.env,
) {
  return assertReleaseContext("refs/heads/main", dryRun, env);
}

export function assertLauncherReleaseContext(
  version: string,
  dryRun: boolean,
  env: NodeJS.ProcessEnv = process.env,
) {
  versionParts(version);
  if (dryRun && env.GITHUB_REF === "refs/heads/main") {
    return assertMainReleaseContext(dryRun, env);
  }
  return assertReleaseContext(`refs/tags/v${version}`, dryRun, env);
}

function assertReleaseContext(
  expectedRef: string,
  dryRun: boolean,
  env: NodeJS.ProcessEnv,
): {
  commit: string;
  runUrl?: string;
} {
  assert.equal(env.CI, "true", "Release staging is CI-only");
  assert.equal(
    env.GITHUB_ACTIONS,
    "true",
    "Release staging requires GitHub Actions",
  );
  assert.equal(
    env.GITHUB_REPOSITORY,
    repository,
    `Release staging is restricted to ${repository}`,
  );
  assert.equal(
    env.GITHUB_REF,
    expectedRef,
    `Release staging is restricted to ${expectedRef}`,
  );
  for (const key of ["NPM_TOKEN", "NODE_AUTH_TOKEN"]) {
    assert.ok(!env[key], `${key} must not be passed to release jobs`);
  }
  const commit = env.GITHUB_SHA ?? "";
  assert.match(commit, /^[a-f0-9]{40}$/, "Expected 40-character GITHUB_SHA");
  if (!dryRun) {
    assert.ok(
      env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      "npm staging requires GitHub OIDC (id-token: write)",
    );
  }
  const serverUrl = env.GITHUB_SERVER_URL;
  const runId = env.GITHUB_RUN_ID;
  const runUrl =
    serverUrl && runId
      ? `${serverUrl}/${repository}/actions/runs/${runId}`
      : undefined;
  return { commit, runUrl };
}
