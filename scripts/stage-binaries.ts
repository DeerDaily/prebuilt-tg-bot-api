import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import process from "node:process";
import { assemble } from "./assemble.ts";
import { command, isMain } from "./command.ts";
import { readPackedPackages, readUpstreamPin } from "./manifests.ts";
import {
  assertMainReleaseContext,
  binaryPackageNames,
  type GitHubRelease,
  planDraftRelease,
  readStagedTarball,
  repository,
  type StagedPackage,
  type StageOutcome,
  stageBinaryBatch,
  toStagedPackage,
  verifyTarball,
  writeStageSummary,
} from "./release.ts";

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
  const writeSummary = (outcomes: StageOutcome[], notes?: string[]) =>
    writeStageSummary({
      title: "Binary packages stage summary",
      commit,
      dryRun,
      outcomes,
      notes,
    });
  const upstream = await readUpstreamPin("upstream.json");

  await assemble({ includeLauncher: false });

  const assets: Record<string, string> = {};
  for (const entry of await readdir("dist/release", { withFileTypes: true })) {
    assert.ok(
      entry.isFile(),
      `Unexpected directory in dist/release: ${entry.name}`,
    );
    const bytes = await readFile(`dist/release/${entry.name}`);
    assets[entry.name] = createHash("sha256").update(bytes).digest("hex");
  }

  const packed = await readPackedPackages("dist/packages.json");
  const expectedNames = binaryPackageNames();
  assert.equal(
    packed.length,
    expectedNames.length,
    `Expected ${expectedNames.length} assembled binary packages, got ${packed.length}`,
  );
  const packages: StagedPackage[] = [];
  for (const name of expectedNames) {
    const pkg = packed.find((item) => item.name === name);
    assert.ok(pkg, `Missing assembled package ${name}`);
    assert.equal(
      pkg.version,
      upstream.version,
      `${name} version must match upstream.json`,
    );
    const staged = toStagedPackage(pkg);
    verifyTarball(staged, await readStagedTarball(staged));
    packages.push(staged);
  }

  const result = await stageBinaryBatch(packages, {
    dryRun,
    runUrl,
    onOutcome: writeSummary,
  });

  if (result.error) {
    await writeSummary(result.outcomes, [
      `Staging stopped: ${result.error.message}`,
      "Skipped GitHub draft release updates because not all packages were staged/verified.",
    ]);
    throw result.error;
  }

  if (dryRun) {
    await writeSummary(result.outcomes, [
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
    await writeSummary(result.outcomes, [
      `GitHub draft release failed: ${message}`,
    ]);
    throw error;
  }

  await writeSummary(result.outcomes, [
    `Draft GitHub Release \`binaries-v${upstream.version}\`: ${draftUrl}`,
    "After approving all four binary packages on npm with 2FA, publish the draft GitHub Release and trigger or re-run `publish-launcher.yml`.",
  ]);
  console.log(`Staged binaries and prepared draft release: ${draftUrl}`);
}

if (isMain(import.meta)) await main();
