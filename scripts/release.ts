import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { gzipSync } from "node:zlib";
import { command } from "./command.ts";
import {
  type BinaryManifest,
  type LauncherManifest,
  npmJsonEntry,
  type PackedPackage,
  parseNpmPackOutput,
} from "./manifests.ts";
import { TARGETS } from "./targets.ts";
import { binaryVersionPattern } from "./versions.ts";

export const repository = "DeerDaily/prebuilt-tg-bot-api";
export const registry = "https://registry.npmjs.org";
export const STAGE_SUMMARY_PATH = "dist/stage-summary.md";
export const PACKAGES_DIR = "dist/packages";

export interface StagedPackage {
  name: string;
  version: string;
  filename: string;
  integrity: string;
  shasum: string;
  tag: "latest" | "build";
}

export interface PublicVersion {
  name: string;
  version: string;
  dist: { integrity: string };
}

export type LookupResult =
  | { status: "absent" }
  | { status: "live"; data: PublicVersion };

export type StageOutcome =
  | {
      pkg: StagedPackage;
      status: "staged";
      stageId: string;
      detail?: never;
    }
  | {
      pkg: StagedPackage;
      status: "live" | "dry-run" | "pending-conflict" | "error";
      detail: string;
      stageId?: never;
    };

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
  assets: GitHubReleaseAsset[];
}

export function binaryPackageNames(): string[] {
  return TARGETS.map((target) => target.packageName);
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
  pkg: Pick<StagedPackage, "name" | "version" | "integrity" | "shasum">,
  bytes: Uint8Array,
): void {
  assert.deepEqual(
    hashes(bytes),
    { integrity: pkg.integrity, shasum: pkg.shasum },
    `Tarball changed: ${pkg.name}@${pkg.version}`,
  );
}

export function validateStageId(value: string): string {
  assert.match(value, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  return value;
}

export function stageReceipt(
  output: string,
  pkg: Pick<StagedPackage, "name" | "version" | "integrity" | "shasum">,
): string {
  const label = `npm stage output for ${pkg.name}`;
  let json: unknown;
  try {
    json = JSON.parse(output) as unknown;
  } catch (cause) {
    throw new Error(`Invalid JSON in ${label}`, { cause });
  }
  const receipt = npmJsonEntry(json, pkg.name, label);
  assert.equal(receipt.name, pkg.name);
  assert.equal(receipt.version, pkg.version);
  assert.equal(receipt.integrity, pkg.integrity);
  assert.equal(receipt.shasum, pkg.shasum);
  assert.ok(
    typeof receipt.stageId === "string",
    `${label}: expected "stageId" to be a string`,
  );
  return validateStageId(receipt.stageId);
}

/**
 * Look up a specific package version on npm, distinguishing confirmed-absent
 * (HTTP 404) from live (HTTP 200) and registry/network errors (thrown).
 */
export async function lookupPublicVersion(
  pkg: Pick<StagedPackage, "name" | "version">,
  fetchImpl: typeof fetch = fetch,
): Promise<LookupResult> {
  const response = await fetchImpl(
    `${registry}/${encodeURIComponent(pkg.name)}/${encodeURIComponent(
      pkg.version,
    )}`,
  );
  if (response.status === 404) return { status: "absent" };
  if (!response.ok) {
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
  assert.equal(typeof body.dist?.integrity, "string");
  return {
    status: "live",
    data: body as PublicVersion,
  };
}

export function assertPublishedIntegrity(
  pkg: Pick<StagedPackage, "name" | "version" | "integrity">,
  existing: PublicVersion,
): void {
  assert.equal(
    existing.dist.integrity,
    pkg.integrity,
    `${pkg.name}@${pkg.version} is already live on npm with different bytes; use a new version`,
  );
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
  const text = parts.join("\n");
  return /\b409\b|\bE409\b|already\s+(?:staged|reserved|exists)|pending\s+stage|staged\s+(?:package|version)\s+.*conflict|cannot\s+publish\s+over/i.test(
    text,
  );
}

export function formatPendingStageConflict(
  pkg: Pick<StagedPackage, "name" | "version">,
  runUrl?: string,
): string {
  const runNote = runUrl ? ` (run: ${runUrl})` : "";
  return `Pending stage conflict for ${pkg.name}@${pkg.version}${runNote}: this version is already reserved by an unapproved stage on npm. Review and approve or reject it in npmjs.com Staged Packages.`;
}

export async function checkPinnedBinariesLive(
  version: string,
  lookup: (
    pkg: Pick<StagedPackage, "name" | "version">,
  ) => Promise<LookupResult> = lookupPublicVersion,
): Promise<{ allLive: boolean; missing: string[] }> {
  assert.match(version, binaryVersionPattern);
  const missing: string[] = [];
  for (const name of binaryPackageNames()) {
    const result = await lookup({ name, version });
    if (result.status === "absent") {
      missing.push(`${name}@${version}`);
    }
  }
  return { allLive: missing.length === 0, missing };
}

export async function stagePackages(
  packages: StagedPackage[],
  io: {
    dryRun: boolean;
    runUrl?: string;
    onLiveMismatch?: "error" | "noop";
    beforeStage?: () => Promise<string[] | undefined>;
    lookup: (pkg: StagedPackage) => Promise<LookupResult>;
    readTarball: (pkg: StagedPackage) => Promise<Uint8Array>;
    stage: (pkg: StagedPackage) => Promise<string>;
    onOutcome?: (outcomes: StageOutcome[]) => void | Promise<void>;
  },
): Promise<{ outcomes: StageOutcome[]; error?: Error; blocked?: string[] }> {
  const onLiveMismatch = io.onLiveMismatch ?? "error";
  const outcomes: StageOutcome[] = [];
  let beforeStageChecked = false;
  const record = async (outcome: StageOutcome) => {
    outcomes.push(outcome);
    await io.onOutcome?.([...outcomes]);
  };
  for (const pkg of packages) {
    let lookup: LookupResult;
    try {
      lookup = await io.lookup(pkg);
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      await record({ pkg, status: "error", detail: error.message });
      return { outcomes, error };
    }
    if (lookup.status === "live") {
      if (lookup.data.dist.integrity === pkg.integrity) {
        await record({
          pkg,
          status: "live",
          detail: "already live on npm (matching integrity)",
        });
        continue;
      }
      if (onLiveMismatch === "noop") {
        await record({
          pkg,
          status: "live",
          detail: "already live on npm (version unchanged; no-op)",
        });
        continue;
      }
      try {
        assertPublishedIntegrity(pkg, lookup.data);
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        await record({ pkg, status: "error", detail: error.message });
        return { outcomes, error };
      }
    }
    if (io.beforeStage && !beforeStageChecked) {
      beforeStageChecked = true;
      let blocked: string[] | undefined;
      try {
        blocked = await io.beforeStage();
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        await record({ pkg, status: "error", detail: error.message });
        return { outcomes, error };
      }
      if (blocked && blocked.length > 0) {
        return { outcomes, blocked };
      }
    }
    if (io.dryRun) {
      await record({
        pkg,
        status: "dry-run",
        detail: `would stage (--tag ${pkg.tag})`,
      });
      continue;
    }
    try {
      verifyTarball(pkg, await io.readTarball(pkg));
      const stageId = stageReceipt(await io.stage(pkg), pkg);
      await record({ pkg, status: "staged", stageId });
    } catch (cause) {
      if (isPendingStageConflict(cause)) {
        const message = formatPendingStageConflict(pkg, io.runUrl);
        const error = new Error(message, { cause });
        await record({ pkg, status: "pending-conflict", detail: message });
        return { outcomes, error };
      }
      const message = cause instanceof Error ? cause.message : String(cause);
      const error = new Error(
        `Failed to stage ${pkg.name}@${pkg.version}: ${message}`,
        { cause },
      );
      await record({ pkg, status: "error", detail: error.message });
      return { outcomes, error };
    }
  }
  return { outcomes };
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
        const statusText =
          outcome.status === "staged"
            ? outcome.status
            : outcome.detail
              ? `${outcome.status}: ${outcome.detail}`
              : outcome.status;
        const stageCell =
          outcome.status === "staged" ? `\`${outcome.stageId}\`` : "-";
        return `| \`${outcome.pkg.name}\` | \`${outcome.pkg.version}\` | \`${outcome.pkg.tag}\` | ${statusText} | ${stageCell} | \`${outcome.pkg.integrity}\` |`;
      }),
      "",
    );
  }
  if (options.notes && options.notes.length > 0) {
    for (const note of options.notes) {
      lines.push(note, "");
    }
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

export function createSummaryWriter(
  options: { title: string; commit: string; dryRun: boolean },
  path = STAGE_SUMMARY_PATH,
): (outcomes: StageOutcome[], notes?: string[]) => Promise<void> {
  return (outcomes, notes = []) =>
    writeStageSummary({ ...options, outcomes, notes }, path);
}

export function tarballPath(
  pkg: Pick<StagedPackage, "filename">,
  packagesDir = PACKAGES_DIR,
): string {
  return join(packagesDir, pkg.filename);
}

export function readStagedTarball(
  pkg: Pick<StagedPackage, "filename">,
  packagesDir = PACKAGES_DIR,
): Promise<Uint8Array> {
  return readFile(tarballPath(pkg, packagesDir));
}

export function stagePublishArgs(
  pkg: Pick<StagedPackage, "filename" | "tag">,
  packagesDir = PACKAGES_DIR,
): string[] {
  return [
    "stage",
    "publish",
    tarballPath(pkg, packagesDir),
    "--registry",
    registry,
    "--access",
    "public",
    "--provenance",
    "--ignore-scripts",
    "--tag",
    pkg.tag,
    "--json",
  ];
}

export async function packPackage(
  directory: string,
  destination: string,
  manifest: BinaryManifest | LauncherManifest,
): Promise<PackedPackage> {
  const output = await command(
    "npm",
    [
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      resolve(destination),
    ],
    { cwd: resolve(directory) },
  );
  const info = parseNpmPackOutput(output, manifest.name);
  return {
    name: manifest.name,
    version: manifest.version,
    filename: info.filename,
    integrity: info.integrity,
    shasum: info.shasum,
    manifest,
  };
}

export function stageTarball(
  pkg: Pick<StagedPackage, "filename" | "tag">,
  packagesDir = PACKAGES_DIR,
): Promise<string> {
  return command("npm", stagePublishArgs(pkg, packagesDir));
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
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const tar = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    tar.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const gz = new Uint8Array(gzipSync(tar));
  // Normalize gzip header mtime (bytes 4..7) and OS byte (byte 9 = Unix) for
  // cross-run and cross-OS determinism.
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = 3;
  return gz;
}

export function assertMainReleaseContext(
  dryRun: boolean,
  env: NodeJS.ProcessEnv = process.env,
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
    "refs/heads/main",
    "Release staging is restricted to refs/heads/main",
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
