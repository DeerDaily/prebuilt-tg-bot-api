import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import process from "node:process";
import { checkVersions } from "./check-versions.ts";
import { isMain } from "./command.ts";
import {
  assertExactBinaryPins,
  readBuiltLauncherManifest,
} from "./manifests.ts";
import {
  assertMainReleaseContext,
  type CommandRunner,
  checkPinnedBinariesLive,
  distTagFor,
  executePackageStage,
  type LookupResult,
  lookupPublicVersion,
  PACKAGES_DIR,
  type PackageRecord,
  packPackage,
  readStagedTarball,
  type StageOutcome,
  verifyTarball,
  writeStageSummary,
} from "./release.ts";
import { LAUNCHER_PACKAGE } from "./targets.ts";

interface StageLauncherIo {
  dryRun: boolean;
  runUrl?: string;
  packagesDir?: string;
  lookup?: (
    pkg: Pick<PackageRecord, "name" | "version">,
  ) => Promise<LookupResult>;
  readTarball?: (pkg: PackageRecord) => Promise<Uint8Array>;
  run?: CommandRunner;
  writeSummary: (outcomes: StageOutcome[], notes?: string[]) => Promise<void>;
}

export async function stageLauncherPackage(
  launcherPkg: PackageRecord,
  binaryVersion: string,
  io: StageLauncherIo,
): Promise<string> {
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
    const notes = [
      `\`${label}\` is already live on npm. Exiting cleanly as a no-op.`,
      ...(sameBytes
        ? []
        : [
            "Bump `packages/launcher/package.json` to release a new launcher version.",
          ]),
    ];
    await io.writeSummary(
      [
        {
          pkg: launcherPkg,
          status: "live",
          detail: sameBytes
            ? "already live on npm (matching integrity)"
            : "already live on npm (version unchanged; no-op)",
        },
      ],
      notes,
    );
    return `${label} is already live on npm; no-op.`;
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
    return `Pinned binary packages not yet live (${missing.join(", ")}); approve binaries first and re-run.`;
  }

  if (io.dryRun) {
    await io.writeSummary(
      [
        {
          pkg: launcherPkg,
          status: "dry-run",
          detail: `would stage (--tag ${distTagFor(launcherPkg.version)})`,
        },
      ],
      ["Dry run: skipped npm staging."],
    );
    return "Dry run complete: verified launcher tarball and live binary pins.";
  }

  const outcome = await executePackageStage(launcherPkg, io);
  if (outcome.status === "error" || outcome.status === "pending-conflict") {
    await io.writeSummary(
      [outcome],
      [`Staging stopped: ${outcome.error.message}`],
    );
    throw outcome.error;
  }
  assert.equal(outcome.status, "staged");
  await io.writeSummary(
    [outcome],
    [`All four pinned binary packages (\`${binaryVersion}\`) are live on npm.`],
  );
  return `Staged ${label} (stage ${outcome.stageId}).`;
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
  const built = await readBuiltLauncherManifest(
    "dist/npm-launcher/package.json",
  );
  assert.equal(
    built.version,
    sourceLauncher.version,
    "Built launcher version must match packages/launcher/package.json",
  );
  assertExactBinaryPins(
    built.optionalDependencies,
    pin.version,
    "dist/npm-launcher/package.json",
  );

  await mkdir(PACKAGES_DIR, { recursive: true });
  const launcherPkg = await packPackage("dist/npm-launcher", PACKAGES_DIR);
  console.log(
    await stageLauncherPackage(launcherPkg, pin.version, {
      dryRun,
      runUrl,
      writeSummary,
    }),
  );
}

if (isMain(import.meta)) await main();
