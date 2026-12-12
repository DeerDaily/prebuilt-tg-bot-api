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
  assertMainReleaseContext,
  checkPinnedBinariesLive,
  createSummaryWriter,
  distTagFor,
  type LookupResult,
  lookupPublicVersion,
  PACKAGES_DIR,
  packPackage,
  readStagedTarball,
  type StagedPackage,
  type StageOutcome,
  stagePackages,
  stageTarball,
  verifyTarball,
} from "./release.ts";
import { LAUNCHER_PACKAGE } from "./targets.ts";

export function createPinnedBinaryGate(
  binaryVersion: string,
  launcherLabel: string,
  check: typeof checkPinnedBinariesLive = checkPinnedBinariesLive,
): {
  beforeStage: () => Promise<string[] | undefined>;
  missingBinaries: () => string[];
} {
  let missing: string[] = [];
  return {
    beforeStage: async () => {
      const binaries = await check(binaryVersion);
      if (binaries.allLive) return undefined;
      missing = binaries.missing;
      const missingList = binaries.missing
        .map((item) => `\`${item}\``)
        .join(", ");
      return [
        `Waiting for pinned binary packages (${binaryVersion}) to be live on npm before staging \`${launcherLabel}\`.`,
        `Missing from npm: ${missingList}.`,
        "Approve the staged binary packages with npm 2FA, wait for npm propagation, then re-run `publish-launcher.yml`.",
      ];
    },
    missingBinaries: () => missing,
  };
}

export function launcherStageDecision(
  result: { outcomes: StageOutcome[]; blocked?: string[] },
  launcherPkg: Pick<StagedPackage, "name" | "version">,
  binaryVersion: string,
  dryRun: boolean,
  missingBinaries: readonly string[] = [],
): {
  kind: "blocked" | "live-noop" | "dry-run" | "staged";
  notes: string[];
  logMessage: string;
} {
  const label = `${launcherPkg.name}@${launcherPkg.version}`;
  if (result.blocked) {
    return {
      kind: "blocked",
      notes: result.blocked,
      logMessage: `Pinned binary packages not yet live (${missingBinaries.join(", ")}); approve binaries first and re-run.`,
    };
  }
  if (
    result.outcomes.length > 0 &&
    result.outcomes.every((outcome) => outcome.status === "live")
  ) {
    const unchangedVersion = result.outcomes.some((outcome) =>
      outcome.detail?.includes("version unchanged"),
    );
    return {
      kind: "live-noop",
      notes: [
        `\`${label}\` is already live on npm. Exiting cleanly as a no-op.`,
        ...(unchangedVersion
          ? [
              "Bump `packages/launcher/package.json` to release a new launcher version.",
            ]
          : []),
      ],
      logMessage: `${label} is already live on npm; no-op.`,
    };
  }
  if (dryRun) {
    return {
      kind: "dry-run",
      notes: ["Dry run: skipped npm staging."],
      logMessage:
        "Dry run complete: verified launcher tarball and live binary pins.",
    };
  }
  const staged = result.outcomes[0];
  assert.ok(
    staged?.status === "staged",
    `Expected staged outcome for ${label}`,
  );
  return {
    kind: "staged",
    notes: [
      `All four pinned binary packages (\`${binaryVersion}\`) are live on npm.`,
    ],
    logMessage: `Staged ${label} (stage ${staged.stageId}).`,
  };
}

export interface StageLauncherIo {
  dryRun: boolean;
  runUrl?: string;
  lookup?: (pkg: StagedPackage) => Promise<LookupResult>;
  checkBinaries?: typeof checkPinnedBinariesLive;
  readTarball?: (pkg: StagedPackage) => Promise<Uint8Array>;
  stage?: (pkg: StagedPackage) => Promise<string>;
  writeSummary: (outcomes: StageOutcome[], notes?: string[]) => Promise<void>;
}

export async function stageLauncherPackage(
  launcherPkg: StagedPackage,
  binaryVersion: string,
  io: StageLauncherIo,
): Promise<{
  kind: "blocked" | "live-noop" | "dry-run" | "staged";
  notes: string[];
  logMessage: string;
  outcomes: StageOutcome[];
}> {
  const binaryGate = createPinnedBinaryGate(
    binaryVersion,
    `${launcherPkg.name}@${launcherPkg.version}`,
    io.checkBinaries ?? checkPinnedBinariesLive,
  );
  const result = await stagePackages([launcherPkg], {
    dryRun: io.dryRun,
    runUrl: io.runUrl,
    onLiveMismatch: "noop",
    lookup: io.lookup ?? lookupPublicVersion,
    beforeStage: binaryGate.beforeStage,
    readTarball: io.readTarball ?? readStagedTarball,
    stage: io.stage ?? stageTarball,
    onOutcome: io.writeSummary,
  });

  if (result.error) {
    await io.writeSummary(result.outcomes, [
      `Staging stopped: ${result.error.message}`,
    ]);
    throw result.error;
  }

  const decision = launcherStageDecision(
    result,
    launcherPkg,
    binaryVersion,
    io.dryRun,
    binaryGate.missingBinaries(),
  );
  await io.writeSummary(result.outcomes, decision.notes);
  return { ...decision, outcomes: result.outcomes };
}

async function main(): Promise<void> {
  const dryRun = process.env.DRY_RUN === "true";
  const { commit, runUrl } = assertMainReleaseContext(dryRun);
  const writeSummary = createSummaryWriter({
    title: "Launcher package stage summary",
    commit,
    dryRun,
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
  const binaryVersion = upstream.version;

  await mkdir(PACKAGES_DIR, { recursive: true });
  const packed = await packPackage("dist/npm-launcher", PACKAGES_DIR, manifest);
  const launcherPkg: StagedPackage = {
    name: packed.name,
    version: packed.version,
    filename: packed.filename,
    integrity: packed.integrity,
    shasum: packed.shasum,
    tag: distTagFor(packed.version),
  };
  verifyTarball(launcherPkg, await readStagedTarball(launcherPkg));

  const decision = await stageLauncherPackage(launcherPkg, binaryVersion, {
    dryRun,
    runUrl,
    writeSummary,
  });
  console.log(decision.logMessage);
}

if (isMain(import.meta)) await main();
