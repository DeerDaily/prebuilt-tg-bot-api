import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import process from "node:process";
import { checkVersions } from "./check-versions.ts";
import { command, isMain } from "./command.ts";
import {
  assertMainReleaseContext,
  checkPinnedBinariesLive,
  distTagFor,
  formatStageSummary,
  lookupPublicVersion,
  registry,
  type StagedPackage,
  type StageOutcome,
  stagePackages,
  verifyTarball,
} from "./release.ts";
import { LAUNCHER_PACKAGE, TARGETS } from "./targets.ts";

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
      title: "Launcher package stage summary",
      commit,
      dryRun,
      outcomes,
      notes,
    }),
    "utf8",
  );
}

async function main(): Promise<void> {
  const dryRun = process.env.DRY_RUN === "true";
  const { commit, runUrl } = assertMainReleaseContext(dryRun);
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
  const binaryVersions = new Set(
    TARGETS.map(
      (target) => manifest.optionalDependencies?.[target.packageName],
    ),
  );
  assert.equal(
    binaryVersions.size,
    1,
    "Launcher optionalDependencies must pin one exact binary version",
  );
  const binaryVersion = [...binaryVersions][0];
  assert.equal(
    binaryVersion,
    upstream.version,
    "Launcher optionalDependencies must match upstream.json",
  );

  await mkdir("dist/packages", { recursive: true });
  const info = (
    JSON.parse(
      await command("npm", [
        "pack",
        "./dist/npm-launcher",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        resolve("dist/packages"),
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
  verifyTarball(
    launcherPkg,
    await readFile(`dist/packages/${launcherPkg.filename}`),
  );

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
    readTarball: (pkg) => readFile(`dist/packages/${pkg.filename}`),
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
    ]);
    throw result.error;
  }

  if (result.blocked) {
    await writeSummary(commit, dryRun, result.outcomes, result.blocked);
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
    await writeSummary(commit, dryRun, result.outcomes, notes);
    console.log(
      `${launcherPkg.name}@${launcherPkg.version} is already live on npm; no-op.`,
    );
    return;
  }

  if (dryRun) {
    await writeSummary(commit, dryRun, result.outcomes, [
      "Dry run: skipped npm staging.",
    ]);
    console.log(
      "Dry run complete: verified launcher tarball and live binary pins.",
    );
    return;
  }

  await writeSummary(commit, dryRun, result.outcomes, [
    `All four pinned binary packages (\`${binaryVersion}\`) are live on npm.`,
  ]);
  console.log(
    `Staged ${launcherPkg.name}@${launcherPkg.version} (stage ${result.outcomes[0]?.stageId}).`,
  );
}

if (isMain(import.meta.url)) await main();
