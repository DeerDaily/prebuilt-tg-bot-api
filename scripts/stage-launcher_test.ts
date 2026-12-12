import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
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

function launcherPkg(version = "0.1.0"): PackageRecord {
  return {
    name: LAUNCHER_PACKAGE,
    version,
    filename: `deerdaily-bot-api-${version}.tgz`,
    ...hashes(bytes),
  };
}

function receipt(pkg: PackageRecord, id = stageId): string {
  return JSON.stringify({ [pkg.name]: { ...pkg, stageId: id } });
}

function liveEntry(
  name: string,
  version: string,
  integrity: string,
): LookupResult {
  return { status: "live", data: { name, version, dist: { integrity } } };
}

test("stageLauncherPackage blocks in real and dry-run modes when any single pinned binary is absent", async () => {
  const pkg = launcherPkg();

  for (const missingName of binaryNames) {
    for (const dryRun of [false, true]) {
      const lookups: string[] = [];
      let summary: { outcomes: StageOutcome[]; notes?: string[] } | undefined;
      let ran = false;

      const log = await stageLauncherPackage(pkg, "10.3.0", {
        dryRun,
        lookup: (item) => {
          lookups.push(`${item.name}@${item.version}`);
          return Promise.resolve(
            item.name === pkg.name || item.name === missingName
              ? { status: "absent" }
              : liveEntry(item.name, item.version, "sha512-x"),
          );
        },
        readTarball: () => Promise.resolve(bytes),
        run: () => {
          ran = true;
          return Promise.reject(new Error("must not stage while blocked"));
        },
        writeSummary: (outcomes, notes) => {
          summary = { outcomes, notes };
          return Promise.resolve();
        },
      });

      assert.equal(ran, false);
      assert.deepEqual(
        lookups.sort(),
        [
          `${LAUNCHER_PACKAGE}@0.1.0`,
          ...binaryNames.map((name) => `${name}@10.3.0`),
        ].sort(),
      );
      assert.match(log, new RegExp(missingName));
      assert.deepEqual(summary?.outcomes, []);
      assert.ok(summary?.notes?.join("\n").includes(`${missingName}@10.3.0`));
    }
  }
});

test("stageLauncherPackage treats live versions as no-op without checking binaries and distinguishes changed bytes", async () => {
  const pkg = launcherPkg();

  for (const { integrity, expectBumpReminder } of [
    { integrity: pkg.integrity, expectBumpReminder: false },
    { integrity: "sha512-different", expectBumpReminder: true },
  ]) {
    const lookups: string[] = [];
    let summary: { outcomes: StageOutcome[]; notes?: string[] } | undefined;

    const log = await stageLauncherPackage(pkg, "10.3.0", {
      dryRun: false,
      lookup: (item) => {
        lookups.push(item.name);
        return Promise.resolve(liveEntry(item.name, item.version, integrity));
      },
      readTarball: () => Promise.resolve(bytes),
      run: () => Promise.reject(new Error("must not stage live version")),
      writeSummary: (outcomes, notes) => {
        summary = { outcomes, notes };
        return Promise.resolve();
      },
    });

    assert.deepEqual(lookups, [pkg.name]);
    assert.match(log, /already live on npm/);
    assert.equal(summary?.outcomes[0]?.status, "live");
    const notesText = summary?.notes?.join("\n") ?? "";
    assert.match(notesText, /already live on npm/);
    assert.equal(
      /Bump `packages\/launcher\/package\.json`/.test(notesText),
      expectBumpReminder,
    );
  }
});

test("stageLauncherPackage writes dry-run summaries, stages through npm, verifies tarballs, and records errors", async () => {
  const pkg = launcherPkg();
  const lookupAllLiveBinaries = (
    item: Pick<PackageRecord, "name" | "version">,
  ): Promise<LookupResult> =>
    Promise.resolve(
      item.name === pkg.name
        ? { status: "absent" }
        : liveEntry(item.name, item.version, "sha512-x"),
    );

  // Dry run must write its summary without invoking npm stage.
  let drySummary: { outcomes: StageOutcome[]; notes?: string[] } | undefined;
  const dryLog = await stageLauncherPackage(pkg, "10.3.0", {
    dryRun: true,
    lookup: lookupAllLiveBinaries,
    readTarball: () => Promise.resolve(bytes),
    run: () => Promise.reject(new Error("must not stage in dry-run")),
    writeSummary: (outcomes, notes) => {
      drySummary = { outcomes, notes };
      return Promise.resolve();
    },
  });
  assert.match(dryLog, /Dry run complete/);
  assert.equal(drySummary?.outcomes[0]?.status, "dry-run");
  assert.match(drySummary?.notes?.join("\n") ?? "", /Dry run/);

  // Corrupt tarball fails preflight before any lookup or stage.
  await assert.rejects(
    () =>
      stageLauncherPackage(pkg, "10.3.0", {
        dryRun: true,
        lookup: () => Promise.reject(new Error("must not look up")),
        readTarball: () => Promise.resolve(new TextEncoder().encode("corrupt")),
        run: () => Promise.reject(new Error("must not stage")),
        writeSummary: () => Promise.resolve(),
      }),
    /Tarball changed/,
  );

  // Successful stage passes exact tarball/tag and records stageId in summary and log.
  const commands: Array<{ program: string; args: string[] }> = [];
  let stagedSummary: { outcomes: StageOutcome[]; notes?: string[] } | undefined;
  const stagedLog = await stageLauncherPackage(pkg, "10.3.0", {
    dryRun: false,
    lookup: lookupAllLiveBinaries,
    readTarball: () => Promise.resolve(bytes),
    run: (program, args) => {
      commands.push({ program, args });
      return Promise.resolve(receipt(pkg));
    },
    writeSummary: (outcomes, notes) => {
      stagedSummary = { outcomes, notes };
      return Promise.resolve();
    },
  });
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.program, "npm");
  assert.ok(commands[0]?.args.includes(join("dist", "packages", pkg.filename)));
  assert.ok(commands[0]?.args.includes("latest"));
  assert.ok(stagedLog.includes(stageId));
  assert.deepEqual(stagedSummary?.outcomes, [
    { pkg, status: "staged", stageId },
  ]);

  // Registry lookup error writes an error summary and rejects.
  let errorSummary: { outcomes: StageOutcome[]; notes?: string[] } | undefined;
  await assert.rejects(
    () =>
      stageLauncherPackage(pkg, "10.3.0", {
        dryRun: false,
        lookup: (item) =>
          item.name === pkg.name
            ? Promise.resolve({ status: "absent" })
            : Promise.reject(new Error("HTTP 502")),
        readTarball: () => Promise.resolve(bytes),
        run: () => Promise.reject(new Error("must not stage")),
        writeSummary: (outcomes, notes) => {
          errorSummary = { outcomes, notes };
          return Promise.resolve();
        },
      }),
    /HTTP 502/,
  );
  assert.equal(errorSummary?.outcomes[0]?.status, "error");
  assert.match(
    errorSummary?.notes?.join("\n") ?? "",
    /Staging stopped: HTTP 502/,
  );
});
