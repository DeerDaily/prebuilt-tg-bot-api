import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import process from "node:process";
import { assemble, type PackedPackage } from "./assemble.ts";
import { command, isMain } from "./command.ts";
import {
  assertMainReleaseContext,
  binaryPackageNames,
  createDeterministicTarGz,
  distTagFor,
  formatStageSummary,
  type GitHubRelease,
  hashes,
  lookupPublicVersion,
  planDraftRelease,
  registry,
  repository,
  type StagedPackage,
  type StageOutcome,
  stagePackages,
  verifyTarball,
} from "./release.ts";

const summaryPath = "dist/stage-summary.md";

async function writeSummary(
  commit: string,
  dryRun: boolean,
  outcomes: StageOutcome[],
  notes: string[] = [],
): Promise<void> {
  await mkdir("dist", { recursive: true });
  await writeFile(
    summaryPath,
    formatStageSummary({
      title: "Binary packages stage summary",
      commit,
      dryRun,
      outcomes,
      notes,
    }),
    "utf8",
  );
}

async function verifyTagPointsToCommit(
  tag: string,
  commit: string,
): Promise<void> {
  const refs = JSON.parse(
    await command("gh", [
      "api",
      `repos/${repository}/git/matching-refs/tags/${tag}`,
    ]),
  ) as Array<{ ref: string; object: { type: string; sha: string } }>;
  let tagObject = refs.find((ref) => ref.ref === `refs/tags/${tag}`)?.object;
  for (let depth = 0; tagObject?.type === "tag" && depth < 8; depth++) {
    const annotated = JSON.parse(
      await command("gh", [
        "api",
        `repos/${repository}/git/tags/${tagObject.sha}`,
      ]),
    ) as { object: { type: string; sha: string } };
    tagObject = annotated.object;
  }
  if (tagObject) {
    assert.equal(tagObject.type, "commit", "Cannot resolve existing tag");
    assert.equal(
      tagObject.sha,
      commit,
      `Existing tag ${tag} points at ${tagObject.sha} instead of ${commit}; refusing to modify`,
    );
  }
}

async function createOrUpdateDraftRelease(
  version: string,
  commit: string,
  assets: Record<string, string>,
): Promise<string> {
  const tag = `binaries-v${version}`;
  await verifyTagPointsToCommit(tag, commit);
  const pages = JSON.parse(
    await command("gh", [
      "api",
      "--paginate",
      "--slurp",
      `repos/${repository}/releases?per_page=100`,
    ]),
  ) as GitHubRelease[][];
  const existing = pages.flat().find((item) => item.tag_name === tag);
  const plan = planDraftRelease(existing, { tag, commit, assets });
  let release = existing;
  if (plan.action === "create") {
    release = JSON.parse(
      await command("gh", [
        "api",
        "--method",
        "POST",
        `repos/${repository}/releases`,
        "-f",
        `tag_name=${tag}`,
        "-f",
        `target_commitish=${commit}`,
        "-f",
        `name=Bot API ${version} binaries`,
        "-F",
        "draft=true",
        "-F",
        `prerelease=${version.includes("-")}`,
        "-F",
        "generate_release_notes=true",
      ]),
    ) as GitHubRelease;
  }
  if (plan.missingAssets.length > 0) {
    await command("gh", [
      "release",
      "upload",
      tag,
      ...plan.missingAssets.map((name) => `dist/release/${name}`),
      "--repo",
      repository,
    ]);
  }
  return (
    release?.html_url ?? `https://github.com/${repository}/releases/tag/${tag}`
  );
}

async function main(): Promise<void> {
  const dryRun = process.env.DRY_RUN === "true";
  const { commit, runUrl } = assertMainReleaseContext(dryRun);
  const upstream = JSON.parse(await readFile("upstream.json", "utf8")) as {
    version: string;
  };

  await assemble({ includeLauncher: false });
  const licenseFiles: Record<string, Uint8Array> = {};
  for (const entry of await readdir("dist/release/LICENSES", {
    withFileTypes: true,
  })) {
    assert.ok(
      entry.isFile(),
      `Unexpected directory in dist/release/LICENSES: ${entry.name}`,
    );
    licenseFiles[entry.name] = await readFile(
      `dist/release/LICENSES/${entry.name}`,
    );
  }
  await writeFile(
    "dist/release/LICENSES.tar.gz",
    createDeterministicTarGz("LICENSES", licenseFiles),
  );
  await rm("dist/release/LICENSES", { recursive: true, force: true });

  const assets: Record<string, string> = {};
  for (const entry of await readdir("dist/release", { withFileTypes: true })) {
    assert.ok(
      entry.isFile(),
      `Unexpected directory in dist/release: ${entry.name}`,
    );
    const bytes = await readFile(`dist/release/${entry.name}`);
    assets[entry.name] = createHash("sha256").update(bytes).digest("hex");
  }

  const packed = JSON.parse(
    await readFile("dist/packages.json", "utf8"),
  ) as PackedPackage[];
  const packages: StagedPackage[] = [];
  for (const name of binaryPackageNames()) {
    const pkg = packed.find((item) => item.name === name);
    assert.ok(pkg, `Missing assembled package ${name}`);
    assert.equal(
      pkg.version,
      upstream.version,
      `${name} version must match upstream.json`,
    );
    const bytes = await readFile(`dist/packages/${pkg.filename}`);
    const digest = hashes(bytes);
    assert.equal(digest.integrity, pkg.integrity);
    const staged: StagedPackage = {
      name: pkg.name,
      version: pkg.version,
      filename: pkg.filename,
      integrity: digest.integrity,
      shasum: digest.shasum,
      tag: distTagFor(pkg.version),
    };
    verifyTarball(staged, bytes);
    packages.push(staged);
  }

  const result = await stagePackages(packages, {
    dryRun,
    runUrl,
    lookup: lookupPublicVersion,
    stage: (pkg) =>
      command("npm", [
        "stage",
        "publish",
        `dist/packages/${pkg.filename}`,
        "--registry",
        registry,
        "--access",
        "public",
        "--provenance",
        "--ignore-scripts",
        "--tag",
        pkg.tag,
        "--json",
      ]),
    onOutcome: (outcomes) => writeSummary(commit, dryRun, outcomes),
  });

  if (result.error) {
    await writeSummary(commit, dryRun, result.outcomes, [
      `Staging stopped: ${result.error.message}`,
      "Skipped GitHub draft release updates because not all packages were staged/verified.",
    ]);
    throw result.error;
  }

  if (dryRun) {
    await writeSummary(commit, dryRun, result.outcomes, [
      "Dry run: skipped both npm staging and GitHub draft release writes.",
    ]);
    console.log("Dry run complete: verified assembled binaries and tarballs.");
    return;
  }

  let draftUrl: string;
  try {
    draftUrl = await createOrUpdateDraftRelease(
      upstream.version,
      commit,
      assets,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await writeSummary(commit, dryRun, result.outcomes, [
      `GitHub draft release failed: ${message}`,
    ]);
    throw error;
  }

  await writeSummary(commit, dryRun, result.outcomes, [
    `Draft GitHub Release \`binaries-v${upstream.version}\`: ${draftUrl}`,
    "After approving all four binary packages on npm with 2FA, publish the draft GitHub Release and trigger or re-run `publish-launcher.yml`.",
  ]);
  console.log(`Staged binaries and prepared draft release: ${draftUrl}`);
}

if (isMain(import.meta.url)) await main();
