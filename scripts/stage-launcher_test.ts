import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  createNpmStageWriter,
  hashes,
  type LookupResult,
  type PackageRecord,
  type StageOutcome,
} from "./release.ts";
import { stageLauncherPackage } from "./stage-launcher.ts";
import { LAUNCHER_PACKAGE, TARGETS } from "./targets.ts";

const bytes = new TextEncoder().encode("launcher tarball payload");
const stageId = "01234567-89ab-4cde-8012-3456789abcde";
const binaryNames = TARGETS.map((target) => target.packageName);

const pkg: PackageRecord = {
  name: LAUNCHER_PACKAGE,
  version: "0.1.0",
  filename: "deerdaily-bot-api-0.1.0.tgz",
  ...hashes(bytes),
};

const liveEntry = (
  name: string,
  version: string,
  integrity = "sha512-x",
): LookupResult => ({
  status: "live",
  data: { name, version, dist: { integrity } },
});

function createHarness(
  handler?: (program: string, args: string[]) => Promise<string>,
) {
  const lookups: string[] = [];
  const commands: Array<{ program: string; args: string[] }> = [];
  let summary: { outcomes: StageOutcome[]; notes?: string[] } | undefined;
  const stage = createNpmStageWriter((program, args) => {
    commands.push({ program, args });
    if (!handler) return Promise.reject(new Error("unexpected npm write"));
    return handler(program, args);
  });
  const writeSummary = (outcomes: StageOutcome[], notes?: string[]) => {
    summary = { outcomes, notes };
    return Promise.resolve();
  };
  return {
    lookups,
    commands,
    stage,
    writeSummary,
    get summary() {
      return summary;
    },
  };
}

test("stageLauncherPackage blocks in real and dry-run modes when any single pinned binary is absent", async () => {
  for (const missingName of binaryNames) {
    for (const dryRun of [false, true] as const) {
      const h = createHarness();
      await assert.rejects(
        stageLauncherPackage(pkg, "10.3.0", {
          ...(dryRun ? { dryRun: true } : { dryRun: false, stage: h.stage }),
          lookup: (item) => {
            h.lookups.push(`${item.name}@${item.version}`);
            return Promise.resolve(
              item.name === pkg.name || item.name === missingName
                ? { status: "absent" }
                : liveEntry(item.name, item.version),
            );
          },
          readTarball: () => Promise.resolve(bytes),
          writeSummary: h.writeSummary,
        }),
        {
          message: `Cannot stage ${pkg.name}@${pkg.version}. Missing from npm: ${missingName}@10.3.0`,
        },
      );
      assert.equal(h.commands.length, 0);
      assert.deepEqual(
        h.lookups.sort(),
        [
          `${LAUNCHER_PACKAGE}@0.1.0`,
          ...binaryNames.map((name) => `${name}@10.3.0`),
        ].sort(),
      );
      assert.deepEqual(h.summary?.outcomes, []);
      assert.ok(
        h.summary?.notes?.join("\n").includes(`\`${missingName}@10.3.0\``),
      );
    }
  }
});

test("live launchers require matching integrity before skipping staging", async () => {
  for (const dryRun of [false, true] as const) {
    const h = createHarness();
    const check = (integrity: string) =>
      stageLauncherPackage(pkg, "10.3.0", {
        ...(dryRun ? { dryRun: true } : { dryRun: false, stage: h.stage }),
        lookup: (item) => {
          h.lookups.push(item.name);
          return Promise.resolve(liveEntry(item.name, item.version, integrity));
        },
        readTarball: () => Promise.resolve(bytes),
        writeSummary: h.writeSummary,
      });

    assert.equal((await check(pkg.integrity)).status, "live");
    assert.equal(h.summary?.outcomes[0]?.status, "live");
    await assert.rejects(check("sha512-different"), /different bytes/);
    assert.equal(h.summary?.outcomes[0]?.status, "error");
    assert.match(h.summary?.notes?.join("\n") ?? "", /different bytes/);
    assert.deepEqual(h.lookups, [pkg.name, pkg.name]);
    assert.equal(h.commands.length, 0);
  }
});

test("stageLauncherPackage enforces dry-run without writer, stages through npm, verifies tarballs, and records errors", async () => {
  const lookupAllLiveBinaries = (
    item: Pick<PackageRecord, "name" | "version">,
  ): Promise<LookupResult> =>
    Promise.resolve(
      item.name === pkg.name
        ? { status: "absent" }
        : liveEntry(item.name, item.version),
    );

  // Dry run writes its summary without a stage writer.
  const dry = createHarness();
  const dryOutcome = await stageLauncherPackage(pkg, "10.3.0", {
    dryRun: true,
    lookup: lookupAllLiveBinaries,
    readTarball: () => Promise.resolve(bytes),
    writeSummary: dry.writeSummary,
  });
  assert.equal(dryOutcome?.status, "dry-run");
  assert.match(dry.summary?.notes?.join("\n") ?? "", /Dry run/);

  // Corrupt tarball fails preflight before any lookup or stage.
  const corrupt = createHarness();
  await assert.rejects(
    () =>
      stageLauncherPackage(pkg, "10.3.0", {
        dryRun: false,
        stage: corrupt.stage,
        lookup: () => Promise.reject(new Error("must not look up")),
        readTarball: () => Promise.resolve(new TextEncoder().encode("corrupt")),
        writeSummary: corrupt.writeSummary,
      }),
    /Tarball changed/,
  );
  assert.equal(corrupt.commands.length, 0);

  // Successful stage passes exact tarball/tag and records stageId in summary.
  const staged = createHarness(() =>
    Promise.resolve(JSON.stringify({ [pkg.name]: { ...pkg, stageId } })),
  );
  const stagedOutcome = await stageLauncherPackage(pkg, "10.3.0", {
    dryRun: false,
    stage: staged.stage,
    lookup: lookupAllLiveBinaries,
    readTarball: () => Promise.resolve(bytes),
    writeSummary: staged.writeSummary,
  });
  assert.equal(staged.commands.length, 1);
  assert.equal(staged.commands[0]?.program, "npm");
  assert.ok(
    staged.commands[0]?.args.includes(join("dist", "packages", pkg.filename)),
  );
  assert.ok(staged.commands[0]?.args.includes("latest"));
  assert.deepEqual(stagedOutcome, { pkg, status: "staged", stageId });
  assert.deepEqual(staged.summary?.outcomes, [stagedOutcome]);

  // Registry lookup error writes an error summary and rejects with zero writes.
  const failed = createHarness();
  await assert.rejects(
    () =>
      stageLauncherPackage(pkg, "10.3.0", {
        dryRun: false,
        stage: failed.stage,
        lookup: (item) =>
          item.name === pkg.name
            ? Promise.resolve({ status: "absent" })
            : Promise.reject(new Error("HTTP 502")),
        readTarball: () => Promise.resolve(bytes),
        writeSummary: failed.writeSummary,
      }),
    /HTTP 502/,
  );
  assert.equal(failed.commands.length, 0);
  assert.equal(failed.summary?.outcomes[0]?.status, "error");
  assert.match(
    failed.summary?.notes?.join("\n") ?? "",
    /Staging stopped: HTTP 502/,
  );
});
