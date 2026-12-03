import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import process from "node:process";
import { targets } from "./targets.ts";
import { binaryVersionPattern } from "./versions.ts";

export const repository = "DeerDaily/prebuilt-tg-bot-api";
export const registry = "https://registry.npmjs.org";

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

export interface StageOutcome {
  pkg: StagedPackage;
  status: "staged" | "live" | "dry-run" | "pending-conflict" | "error";
  stageId?: string;
  detail?: string;
}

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
  return targets.map((target) => `@deerdaily/bot-api-${target}`);
}

export function distTagFor(version: string): "latest" | "build" {
  assert.match(
    version,
    binaryVersionPattern,
    `Invalid package version: ${version}`,
  );
  return version.includes("-") ? "build" : "latest";
}

export function hashes(
  bytes: Uint8Array,
): { integrity: string; shasum: string } {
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
  const json = JSON.parse(output);
  // npm 11.19 uses a package-name key for --json; accept the unwrapped form too.
  const receipt = json[pkg.name] ?? json;
  assert.equal(receipt.name, pkg.name);
  assert.equal(receipt.version, pkg.version);
  assert.equal(receipt.integrity, pkg.integrity);
  assert.equal(receipt.shasum, pkg.shasum);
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
    `${registry}/${encodeURIComponent(pkg.name)}/${
      encodeURIComponent(pkg.version)
    }`,
  );
  if (response.status === 404) return { status: "absent" };
  if (!response.ok) {
    throw new Error(
      `Registry lookup failed for ${pkg.name}@${pkg.version}: HTTP ${response.status}`,
    );
  }
  const body = await response.json() as {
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
  return /\b409\b|\bE409\b|already\s+(?:staged|reserved|exists)|pending\s+stage|staged\s+(?:package|version)\s+.*conflict|cannot\s+publish\s+over/i
    .test(text);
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
    lookup: (pkg: StagedPackage) => Promise<LookupResult>;
    stage: (pkg: StagedPackage) => Promise<string>;
    onOutcome?: (outcomes: StageOutcome[]) => void | Promise<void>;
  },
): Promise<{ outcomes: StageOutcome[]; error?: Error }> {
  const outcomes: StageOutcome[] = [];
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
      try {
        assertPublishedIntegrity(pkg, lookup.data);
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        await record({ pkg, status: "error", detail: error.message });
        return { outcomes, error };
      }
      await record({
        pkg,
        status: "live",
        detail: "already live on npm (matching integrity)",
      });
      continue;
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
        const statusText = outcome.detail
          ? `${outcome.status}: ${outcome.detail}`
          : outcome.status;
        const stageCell = outcome.stageId ? `\`${outcome.stageId}\`` : "-";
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

export function assertMainReleaseContext(dryRun: boolean): {
  commit: string;
  runUrl?: string;
} {
  assert.equal(process.env.CI, "true", "Release staging is CI-only");
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
  assert.equal(
    process.env.GITHUB_REF,
    "refs/heads/main",
    "Release staging is restricted to refs/heads/main",
  );
  for (const key of ["NPM_TOKEN", "NODE_AUTH_TOKEN"]) {
    assert.ok(!process.env[key], `${key} must not be passed to release jobs`);
  }
  const commit = process.env.GITHUB_SHA ?? "";
  assert.match(commit, /^[a-f0-9]{40}$/, "Expected 40-character GITHUB_SHA");
  if (!dryRun) {
    assert.ok(
      process.env.ACTIONS_ID_TOKEN_REQUEST_URL,
      "npm staging requires GitHub OIDC (id-token: write)",
    );
  }
  const serverUrl = process.env.GITHUB_SERVER_URL;
  const runId = process.env.GITHUB_RUN_ID;
  const runUrl = serverUrl && runId
    ? `${serverUrl}/${repository}/actions/runs/${runId}`
    : undefined;
  return { commit, runUrl };
}
