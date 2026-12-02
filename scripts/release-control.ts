import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { command, interactiveCommand, isMain } from "./command.ts";
import { checkReleaseVersions, releaseMetadata } from "./release-github.ts";
import {
  assertPublishedIntegrity,
  matchStage,
  numericId,
  publicVersion,
  registry,
  releaseKind,
  repository,
  requireApprovalDependencies,
  requirePublicBinaries,
  validateStageId,
} from "./release.ts";

const help = `Metadata-only maintainer commands (no native downloads):
  npm run release -- stage-binaries BUILD_RUN_ID [--dry-run]
  npm run release -- retry-binaries STAGING_RUN_ID [ATTEMPT] [--dry-run]
  npm run release -- finalize-binaries STAGING_RUN_ID [ATTEMPT] [--dry-run]
  npm run release -- stage-launcher [--dry-run]
  npm run release -- retry-launcher STAGING_RUN_ID [ATTEMPT] [--dry-run]
  npm run release -- review binaries|launcher STAGING_RUN_ID [ATTEMPT]
  npm run release -- approve binaries|launcher STAGING_RUN_ID STAGE_ID [ATTEMPT] [--dry-run]

ATTEMPT defaults to 1. Dry runs never dispatch, stage, approve, or publish.
Run from the repository root at the reviewed release commit. Dispatches require
that commit to be main's current head. Review needs GitHub access; approval also
requires npm login and preserves interactive 2FA. Requires Node 24, npm >=11.15, gh.`;

async function main(): Promise<void> {
  const cliArgs = process.argv.slice(2);
  const dryRun = cliArgs.includes("--dry-run");
  const [action, ...args] = cliArgs.filter((arg) => arg !== "--dry-run");
  if (!action || action === "--help") {
    console.log(help);
    return;
  }
  const known = [
    "stage-binaries",
    "retry-binaries",
    "finalize-binaries",
    "stage-launcher",
    "retry-launcher",
    "review",
    "approve",
  ];
  assert.ok(known.includes(action), help);
  const commit = (await command("git", ["rev-parse", "HEAD"])).trim();
  assert.match(commit, /^[a-f0-9]{40}$/);
  if (action === "review" || action === "approve") {
    const kind = releaseKind(args[0]);
    const id = numericId(args[1]);
    const attempt = numericId(args[action === "approve" ? 3 : 2] ?? "1");
    const directory = await mkdtemp(
      join(tmpdir(), "bot-api-release-metadata-"),
    );
    try {
      const release = await releaseMetadata(
        kind,
        id,
        attempt,
        commit,
        directory,
      );
      await checkReleaseVersions(release);
      console.log(JSON.stringify(release, null, 2));
      if (action === "review") return;
      const stageId = validateStageId(args[2]);
      const stage = JSON.parse(
        await command("npm", [
          "stage",
          "view",
          stageId,
          "--json",
          "--registry",
          registry,
        ]),
      );
      const pkg = matchStage(release, stage);
      await requireApprovalDependencies(release, pkg);
      if (kind === "launcher") {
        await requirePublicBinaries(release.binaryVersion!);
      }
      const existing = await publicVersion(pkg);
      if (existing) {
        assertPublishedIntegrity(pkg, existing);
        console.log("Already public with matching integrity.");
        return;
      }
      console.log(
        `${
          dryRun ? "Would approve" : "Approving"
        } ${pkg.name}@${pkg.version}, stage ${stageId}, tag ${pkg.tag}`,
      );
      if (!dryRun) {
        await interactiveCommand("npm", [
          "stage",
          "approve",
          stageId,
          "--registry",
          registry,
          "--browser=false",
        ]);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    return;
  }
  assert.equal(
    (await command("git", ["status", "--porcelain", "--untracked-files=no"]))
      .trim(),
    "",
    "Commit reviewed changes before dispatching a release",
  );
  const mainCommit = JSON.parse(
    await command("gh", ["api", `repos/${repository}/commits/main`]),
  );
  assert.equal(
    mainCommit.sha,
    commit,
    "Dispatches require the reviewed checkout to match main's current head",
  );
  let workflow: string;
  let fields: Record<string, string> = {};
  switch (action) {
    case "stage-binaries":
      workflow = "publish-binaries.yml";
      fields = { phase: "stage", build_run_id: numericId(args[0]) };
      break;
    case "retry-binaries":
    case "finalize-binaries":
      workflow = "publish-binaries.yml";
      fields = {
        phase: action === "retry-binaries" ? "stage" : "finalize",
        staging_run_id: numericId(args[0]),
        staging_attempt: numericId(args[1] ?? "1"),
      };
      break;
    case "stage-launcher":
      workflow = "publish-launcher.yml";
      break;
    case "retry-launcher":
      workflow = "publish-launcher.yml";
      fields = {
        staging_run_id: numericId(args[0]),
        staging_attempt: numericId(args[1] ?? "1"),
      };
      break;
    default:
      throw new Error(help);
  }
  fields.expected_sha = commit;
  const argv = [
    "workflow",
    "run",
    workflow,
    "--repo",
    repository,
    "--ref",
    "main",
    ...Object.entries(fields).flatMap((
      [key, value],
    ) => ["-f", `${key}=${value}`]),
  ];
  console.log(
    `${dryRun ? "Would dispatch" : "Dispatching"} ${workflow} at ${commit}: ${
      JSON.stringify(fields)
    }`,
  );
  if (!dryRun) {
    console.log(await command("gh", argv));
    console.log(
      `Find the run: gh run list --repo ${repository} --workflow ${workflow} --event workflow_dispatch --limit 5`,
    );
  }
}

if (isMain(import.meta.url)) await main();
