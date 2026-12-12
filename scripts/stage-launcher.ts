import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import process from "node:process";
import {
  checkVersions,
  expectedOptionalDependencies,
} from "./check-versions.ts";
import { isMain } from "./command.ts";
import { readLauncherManifest, readUpstreamPin } from "./manifests.ts";
import {
  asError,
  assertMainReleaseContext,
  type CommandRunner,
  checkPinnedBinariesLive,
  executePackageStage,
  type LookupResult,
  lookupPublicVersion,
  PACKAGES_DIR,
  packPackage,
  readStagedTarball,
  type StagedPackage,
  type StageOutcome,
  toStagedPackage,
  verifyTarball,
  writeStageSummary,
} from "./release.ts";
import { LAUNCHER_PACKAGE } from "./targets.ts";

interface StageLauncherIo {
  dryRun: boolean;
  runUrl?: string;
  packagesDir?: string;
  lookup?: (
    pkg: Pick<StagedPackage, "name" | "version">,
  ) => Promise<LookupResult>;
  readTarball?: (pkg: StagedPackage) => Promise<Uint8Array>;
  run?: CommandRunner;
  writeSummary: (outcomes: StageOutcome[], notes?: string[]) => Promise<void>;
}

interface LauncherStageResult {
  kind: "blocked" | "live-noop" | "dry-run" | "staged";
  notes: string[];
  logMessage: string;
  outcomes: StageOutcome[];
}

export async function stageLauncherPackage(
  launcherPkg: StagedPackage,
  binaryVersion: string,
  io: StageLauncherIo,
): Promise<LauncherStageResult> {
  assert.equal(
    launcherPkg.name,
    LAUNCHER_PACKAGE,
    `Expected launcher package ${LAUNCHER_PACKAGE}, got ${launcherPkg.name}`,
  );
  const label = `${launcherPkg.name}@${launcherPkg.version}`;
  const lookup = io.lookup ?? lookupPublicVersion;

  let existing: LookupResult;
  try {
    existing = await lookup(launcherPkg);
  } catch (cause) {
    const error = asError(cause);
    const outcomes: StageOutcome[] = [
      { pkg: launcherPkg, status: "error", detail: error.message },
    ];
    await io.writeSummary(outcomes, [`Staging stopped: ${error.message}`]);
    throw error;
  }

  if (existing.status === "live") {
    const sameBytes = existing.data.dist.integrity === launcherPkg.integrity;
    const outcomes: StageOutcome[] = [
      {
        pkg: launcherPkg,
        status: "live",
        detail: sameBytes
          ? "already live on npm (matching integrity)"
          : "already live on npm (version unchanged; no-op)",
      },
    ];
    const notes = [
      `\`${label}\` is already live on npm. Exiting cleanly as a no-op.`,
      ...(sameBytes
        ? []
        : [
            "Bump `packages/launcher/package.json` to release a new launcher version.",
          ]),
    ];
    await io.writeSummary(outcomes, notes);
    return {
      kind: "live-noop",
      notes,
      logMessage: `${label} is already live on npm; no-op.`,
      outcomes,
    };
  }

  let missing: string[];
  try {
    missing = await checkPinnedBinariesLive(binaryVersion, lookup);
  } catch (cause) {
    const error = asError(cause);
    const outcomes: StageOutcome[] = [
      { pkg: launcherPkg, status: "error", detail: error.message },
    ];
    await io.writeSummary(outcomes, [`Staging stopped: ${error.message}`]);
    throw error;
  }

  if (missing.length > 0) {
    const missingList = missing.map((item) => `\`${item}\``).join(", ");
    const notes = [
      `Waiting for pinned binary packages (${binaryVersion}) to be live on npm before staging \`${label}\`.`,
      `Missing from npm: ${missingList}.`,
      "Approve the staged binary packages with npm 2FA, wait for npm propagation, then re-run `publish-launcher.yml`.",
    ];
    await io.writeSummary([], notes);
    return {
      kind: "blocked",
      notes,
      logMessage: `Pinned binary packages not yet live (${missing.join(", ")}); approve binaries first and re-run.`,
      outcomes: [],
    };
  }

  if (io.dryRun) {
    const outcomes: StageOutcome[] = [
      {
        pkg: launcherPkg,
        status: "dry-run",
        detail: `would stage (--tag ${launcherPkg.tag})`,
      },
    ];
    const notes = ["Dry run: skipped npm staging."];
    await io.writeSummary(outcomes, notes);
    return {
      kind: "dry-run",
      notes,
      logMessage:
        "Dry run complete: verified launcher tarball and live binary pins.",
      outcomes,
    };
  }

  const staged = await executePackageStage(launcherPkg, io);
  const outcomes = [staged.outcome];
  if (staged.error) {
    await io.writeSummary(outcomes, [
      `Staging stopped: ${staged.error.message}`,
    ]);
    throw staged.error;
  }
  assert.equal(staged.outcome.status, "staged");
  const notes = [
    `All four pinned binary packages (\`${binaryVersion}\`) are live on npm.`,
  ];
  await io.writeSummary(outcomes, notes);
  return {
    kind: "staged",
    notes,
    logMessage: `Staged ${label} (stage ${staged.outcome.stageId}).`,
    outcomes,
  };
}

async function main(): Promise<void> {
  const dryRun = process.env.DRY_RUN === "true";
  const { commit, runUrl } = assertMainReleaseContext(dryRun);
  const writeSummary = (outcomes: StageOutcome[], notes?: string[]) =>
    writeStageSummary({
      title: "Launcher package stage summary",
      commit,
      dryRun,
      outcomes,
      notes,
    });
  await checkVersions();

  const upstream = await readUpstreamPin("upstream.json");
  const manifest = await readLauncherManifest("dist/npm-launcher/package.json");
  assert.equal(manifest.name, LAUNCHER_PACKAGE);
  assert.deepEqual(
    manifest.optionalDependencies,
    expectedOptionalDependencies(upstream.version),
    "Launcher optionalDependencies must match the supported targets and upstream.json",
  );

  await mkdir(PACKAGES_DIR, { recursive: true });
  const packed = await packPackage("dist/npm-launcher", PACKAGES_DIR, manifest);
  const launcherPkg = toStagedPackage(packed);
  verifyTarball(launcherPkg, await readStagedTarball(launcherPkg));

  const decision = await stageLauncherPackage(launcherPkg, upstream.version, {
    dryRun,
    runUrl,
    writeSummary,
  });
  console.log(decision.logMessage);
}

if (isMain(import.meta)) await main();
