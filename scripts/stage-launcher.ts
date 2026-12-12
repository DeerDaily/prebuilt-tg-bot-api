import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import process from "node:process";
import { checkVersions } from "./check-versions.ts";
import { isMain } from "./command.ts";
import { readBuiltLauncherManifest } from "./manifests.ts";
import {
  assertMainReleaseContext,
  checkPinnedBinariesLive,
  createStageMode,
  type LookupResult,
  lookupPublicVersion,
  PACKAGES_DIR,
  type PackageRecord,
  packPackage,
  readStagedTarball,
  type StageMode,
  type StageOutcome,
  stageAbsentPackage,
  verifyTarball,
  writeStageSummary,
} from "./release.ts";
import { LAUNCHER_PACKAGE } from "./targets.ts";

type StageLauncherIo = StageMode & {
  runUrl?: string;
  packagesDir?: string;
  lookup?: (
    pkg: Pick<PackageRecord, "name" | "version">,
  ) => Promise<LookupResult>;
  readTarball?: (pkg: PackageRecord) => Promise<Uint8Array>;
  writeSummary: (outcomes: StageOutcome[], notes?: string[]) => Promise<void>;
};

export async function stageLauncherPackage(
  launcherPkg: PackageRecord,
  binaryVersion: string,
  io: StageLauncherIo,
): Promise<StageOutcome | undefined> {
  assert.equal(
    launcherPkg.name,
    LAUNCHER_PACKAGE,
    `Expected launcher package ${LAUNCHER_PACKAGE}, got ${launcherPkg.name}`,
  );
  const label = `${launcherPkg.name}@${launcherPkg.version}`;
  const lookup = io.lookup ?? lookupPublicVersion;
  const readTarball =
    io.readTarball ?? ((item) => readStagedTarball(item, io.packagesDir));

  // Preflight tarball integrity before any registry call or dry-run exit.
  verifyTarball(launcherPkg, await readTarball(launcherPkg));

  const runLookup = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      await io.writeSummary(
        [{ pkg: launcherPkg, status: "error", detail: error.message, error }],
        [`Staging stopped: ${error.message}`],
      );
      throw error;
    }
  };

  const existing = await runLookup(() => lookup(launcherPkg));
  if (existing.status === "live") {
    const sameBytes = existing.data.dist.integrity === launcherPkg.integrity;
    const outcome: StageOutcome = {
      pkg: launcherPkg,
      status: "live",
      detail: sameBytes
        ? "already live on npm (matching integrity)"
        : "already live on npm (version unchanged; no-op)",
    };
    await io.writeSummary(
      [outcome],
      [
        `\`${label}\` is already live on npm. Exiting cleanly as a no-op.`,
        ...(sameBytes
          ? []
          : [
              "Bump `packages/launcher/package.json` to release a new launcher version.",
            ]),
      ],
    );
    return outcome;
  }

  const missing = await runLookup(() =>
    checkPinnedBinariesLive(binaryVersion, lookup),
  );
  if (missing.length > 0) {
    const missingList = missing.map((item) => `\`${item}\``).join(", ");
    await io.writeSummary(
      [],
      [
        `Waiting for pinned binary packages (${binaryVersion}) to be live on npm before staging \`${label}\`.`,
        `Missing from npm: ${missingList}.`,
        "Approve the staged binary packages with npm 2FA, wait for npm propagation, then re-run `publish-launcher.yml`.",
      ],
    );
    return undefined;
  }

  const outcome = await stageAbsentPackage(launcherPkg, io);
  if (outcome.status === "error" || outcome.status === "pending-conflict") {
    await io.writeSummary(
      [outcome],
      [`Staging stopped: ${outcome.error.message}`],
    );
    throw outcome.error;
  }
  await io.writeSummary(
    [outcome],
    outcome.status === "dry-run"
      ? ["Dry run: skipped npm staging."]
      : [
          `All four pinned binary packages (\`${binaryVersion}\`) are live on npm.`,
        ],
  );
  return outcome;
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
  const { pin, launcher: sourceLauncher } = await checkVersions();
  await readBuiltLauncherManifest("dist/npm-launcher/package.json", {
    version: sourceLauncher.version,
    binaryVersion: pin.version,
  });

  await mkdir(PACKAGES_DIR, { recursive: true });
  const launcherPkg = await packPackage("dist/npm-launcher", PACKAGES_DIR);
  const outcome = await stageLauncherPackage(launcherPkg, pin.version, {
    ...createStageMode(dryRun),
    runUrl,
    writeSummary,
  });
  console.log(
    outcome
      ? `${launcherPkg.name}@${launcherPkg.version}: ${outcome.status}`
      : `Waiting for pinned binary packages (${pin.version}) to be live on npm.`,
  );
}

if (isMain(import.meta)) await main();
