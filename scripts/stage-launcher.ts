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
  hashes,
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
    ) as Record<string, { filename: string; integrity: string }>
  )[manifest.name];
  const bytes = await readFile(`dist/packages/${info.filename}`);
  const digest = hashes(bytes);
  assert.equal(digest.integrity, info.integrity);
  const launcherPkg: StagedPackage = {
    name: manifest.name,
    version: manifest.version,
    filename: info.filename,
    integrity: digest.integrity,
    shasum: digest.shasum,
    tag: distTagFor(manifest.version),
  };
  verifyTarball(launcherPkg, bytes);

  const existing = await lookupPublicVersion(launcherPkg);
  if (existing.status === "live") {
    const matches = existing.data.dist.integrity === launcherPkg.integrity;
    const detail = matches
      ? "already live on npm (matching integrity; no-op)"
      : "already live on npm (version unchanged; no-op — bump packages/launcher/package.json to release)";
    await writeSummary(
      commit,
      dryRun,
      [{ pkg: launcherPkg, status: "live", detail }],
      [
        `\`${launcherPkg.name}@${launcherPkg.version}\` is already live on npm. Exiting cleanly as a no-op.`,
      ],
    );
    console.log(
      `${launcherPkg.name}@${launcherPkg.version} is already live on npm; no-op.`,
    );
    return;
  }

  const binaries = await checkPinnedBinariesLive(binaryVersion);
  if (!binaries.allLive) {
    const missingList = binaries.missing
      .map((item) => `\`${item}\``)
      .join(", ");
    await writeSummary(
      commit,
      dryRun,
      [],
      [
        `Waiting for pinned binary packages (${binaryVersion}) to be live on npm before staging \`${launcherPkg.name}@${launcherPkg.version}\`.`,
        `Missing from npm: ${missingList}.`,
        "Approve the staged binary packages with npm 2FA, wait for npm propagation, then re-run `publish-launcher.yml`.",
      ],
    );
    console.log(
      `Pinned binary packages not yet live (${binaries.missing.join(", ")}); approve binaries first and re-run.`,
    );
    return;
  }

  const result = await stagePackages([launcherPkg], {
    dryRun,
    runUrl,
    lookup: () => Promise.resolve({ status: "absent" }),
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
