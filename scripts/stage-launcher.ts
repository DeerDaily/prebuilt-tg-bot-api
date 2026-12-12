import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import {
  checkVersions,
  expectedOptionalDependencies,
} from "./check-versions.ts";
import { command, isMain } from "./command.ts";
import {
  assertMainReleaseContext,
  checkPinnedBinariesLive,
  createSummaryWriter,
  distTagFor,
  lookupPublicVersion,
  PACKAGES_DIR,
  readStagedTarball,
  type StagedPackage,
  stagePackages,
  stageTarball,
  verifyTarball,
} from "./release.ts";
import { LAUNCHER_PACKAGE } from "./targets.ts";

async function main(): Promise<void> {
  const dryRun = process.env.DRY_RUN === "true";
  const { commit, runUrl } = assertMainReleaseContext(dryRun);
  const writeSummary = createSummaryWriter({
    title: "Launcher package stage summary",
    commit,
    dryRun,
  });
  await checkVersions();

  const upstream = JSON.parse(await readFile("upstream.json", "utf8")) as {
    version: string;
  };
  const manifest = JSON.parse(
    await readFile("dist/npm-launcher/package.json", "utf8"),
  ) as {
    name: string;
    version: string;
    optionalDependencies?: Record<string, string>;
  };
  assert.equal(manifest.name, LAUNCHER_PACKAGE);
  assert.deepEqual(
    manifest.optionalDependencies,
    expectedOptionalDependencies(upstream.version),
    "Launcher optionalDependencies must match the supported targets and upstream.json",
  );
  const binaryVersion = upstream.version;

  await mkdir(PACKAGES_DIR, { recursive: true });
  const info = (
    JSON.parse(
      await command("npm", [
        "pack",
        "./dist/npm-launcher",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        resolve(PACKAGES_DIR),
      ]),
    ) as Record<string, { filename: string; integrity: string; shasum: string }>
  )[manifest.name];
  assert.ok(info, `Missing npm pack metadata for ${manifest.name}`);
  assert.equal(
    typeof info.filename,
    "string",
    `Missing filename from npm pack for ${manifest.name}`,
  );
  assert.equal(
    typeof info.integrity,
    "string",
    `Missing integrity from npm pack for ${manifest.name}`,
  );
  assert.equal(
    typeof info.shasum,
    "string",
    `Missing shasum from npm pack for ${manifest.name}`,
  );
  const launcherPkg: StagedPackage = {
    name: manifest.name,
    version: manifest.version,
    filename: info.filename,
    integrity: info.integrity,
    shasum: info.shasum,
    tag: distTagFor(manifest.version),
  };
  verifyTarball(launcherPkg, await readStagedTarball(launcherPkg));

  let missingBinaries: string[] = [];
  const result = await stagePackages([launcherPkg], {
    dryRun,
    runUrl,
    onLiveMismatch: "noop",
    lookup: lookupPublicVersion,
    beforeStage: async () => {
      const binaries = await checkPinnedBinariesLive(binaryVersion);
      if (binaries.allLive) return undefined;
      missingBinaries = binaries.missing;
      const missingList = binaries.missing
        .map((item) => `\`${item}\``)
        .join(", ");
      return [
        `Waiting for pinned binary packages (${binaryVersion}) to be live on npm before staging \`${launcherPkg.name}@${launcherPkg.version}\`.`,
        `Missing from npm: ${missingList}.`,
        "Approve the staged binary packages with npm 2FA, wait for npm propagation, then re-run `publish-launcher.yml`.",
      ];
    },
    readTarball: readStagedTarball,
    stage: stageTarball,
    onOutcome: writeSummary,
  });

  if (result.error) {
    await writeSummary(result.outcomes, [
      `Staging stopped: ${result.error.message}`,
    ]);
    throw result.error;
  }

  if (result.blocked) {
    await writeSummary(result.outcomes, result.blocked);
    console.log(
      `Pinned binary packages not yet live (${missingBinaries.join(", ")}); approve binaries first and re-run.`,
    );
    return;
  }

  if (
    result.outcomes.length > 0 &&
    result.outcomes.every((outcome) => outcome.status === "live")
  ) {
    const unchangedVersion = result.outcomes.some((outcome) =>
      outcome.detail?.includes("version unchanged"),
    );
    const notes = [
      `\`${launcherPkg.name}@${launcherPkg.version}\` is already live on npm. Exiting cleanly as a no-op.`,
      ...(unchangedVersion
        ? [
            "Bump `packages/launcher/package.json` to release a new launcher version.",
          ]
        : []),
    ];
    await writeSummary(result.outcomes, notes);
    console.log(
      `${launcherPkg.name}@${launcherPkg.version} is already live on npm; no-op.`,
    );
    return;
  }

  if (dryRun) {
    await writeSummary(result.outcomes, ["Dry run: skipped npm staging."]);
    console.log(
      "Dry run complete: verified launcher tarball and live binary pins.",
    );
    return;
  }

  await writeSummary(result.outcomes, [
    `All four pinned binary packages (\`${binaryVersion}\`) are live on npm.`,
  ]);
  console.log(
    `Staged ${launcherPkg.name}@${launcherPkg.version} (stage ${result.outcomes[0]?.stageId}).`,
  );
}

if (isMain(import.meta)) await main();
