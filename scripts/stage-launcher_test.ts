import assert from "node:assert/strict";
import { test } from "node:test";
import {
  distTagFor,
  hashes,
  type StagedPackage,
  type StageOutcome,
} from "./release.ts";
import { stageLauncherPackage } from "./stage-launcher.ts";

const bytes = new TextEncoder().encode("launcher tarball payload");
const stageId = "01234567-89ab-4cde-8012-3456789abcde";

function launcherPkg(version = "0.1.0"): StagedPackage {
  return {
    name: "@deerdaily/bot-api",
    version,
    filename: `deerdaily-bot-api-${version}.tgz`,
    ...hashes(bytes),
    tag: distTagFor(version),
  };
}

function receipt(pkg: StagedPackage, id = stageId): string {
  return JSON.stringify({ [pkg.name]: { ...pkg, stageId: id } });
}

test("stageLauncherPackage blocks staging in real and dry-run modes when pinned binaries are not live", async () => {
  const pkg = launcherPkg();
  const missing = [
    "@deerdaily/bot-api-linux-arm64@10.3.0",
    "@deerdaily/bot-api-win32-x64@10.3.0",
  ];

  for (const dryRun of [false, true]) {
    const checkedVersions: string[] = [];
    const summaries: Array<{ outcomes: StageOutcome[]; notes?: string[] }> = [];
    let stageCalls = 0;

    const decision = await stageLauncherPackage(pkg, "10.3.0", {
      dryRun,
      lookup: () => Promise.resolve({ status: "absent" }),
      checkBinaries: (version) => {
        checkedVersions.push(version);
        return Promise.resolve({ allLive: false, missing });
      },
      readTarball: () => Promise.resolve(bytes),
      stage: () => {
        stageCalls++;
        return Promise.reject(new Error("must not stage while blocked"));
      },
      writeSummary: (outcomes, notes) => {
        summaries.push({ outcomes, notes });
        return Promise.resolve();
      },
    });

    assert.equal(decision.kind, "blocked");
    assert.deepEqual(checkedVersions, ["10.3.0"]);
    assert.equal(stageCalls, 0);
    assert.deepEqual(decision.outcomes, []);
    assert.equal(decision.notes.length, 3);
    assert.match(decision.notes[0] ?? "", /10\.3\.0/);
    assert.match(
      decision.notes[1] ?? "",
      /`@deerdaily\/bot-api-linux-arm64@10\.3\.0`, `@deerdaily\/bot-api-win32-x64@10\.3\.0`/,
    );
    assert.match(
      decision.logMessage,
      /@deerdaily\/bot-api-linux-arm64@10\.3\.0, @deerdaily\/bot-api-win32-x64@10\.3\.0/,
    );
    assert.deepEqual(summaries.at(-1)?.notes, decision.notes);
  }
});

test("stageLauncherPackage treats already-live versions as no-op without checking binaries and distinguishes integrity mismatch", async () => {
  const pkg = launcherPkg();

  for (const { integrity, expectBumpReminder } of [
    { integrity: pkg.integrity, expectBumpReminder: false },
    { integrity: "sha512-different", expectBumpReminder: true },
  ]) {
    let binaryChecks = 0;
    let stageCalls = 0;
    const summaries: Array<{ outcomes: StageOutcome[]; notes?: string[] }> = [];

    const decision = await stageLauncherPackage(pkg, "10.3.0", {
      dryRun: false,
      lookup: () =>
        Promise.resolve({
          status: "live",
          data: {
            name: pkg.name,
            version: pkg.version,
            dist: { integrity },
          },
        }),
      checkBinaries: () => {
        binaryChecks++;
        return Promise.reject(
          new Error("must not check binaries on live no-op"),
        );
      },
      readTarball: () => Promise.resolve(bytes),
      stage: () => {
        stageCalls++;
        return Promise.reject(new Error("must not stage live version"));
      },
      writeSummary: (outcomes, notes) => {
        summaries.push({ outcomes, notes });
        return Promise.resolve();
      },
    });

    assert.equal(decision.kind, "live-noop");
    assert.equal(binaryChecks, 0);
    assert.equal(stageCalls, 0);
    assert.equal(decision.notes.length, expectBumpReminder ? 2 : 1);
    assert.match(decision.notes[0] ?? "", /already live on npm/);
    if (expectBumpReminder) {
      assert.match(
        decision.notes[1] ?? "",
        /Bump `packages\/launcher\/package\.json`/,
      );
    }
    assert.deepEqual(summaries.at(-1)?.notes, decision.notes);
  }
});

test("stageLauncherPackage handles dry-run, live staging, and error summary propagation", async () => {
  const pkg = launcherPkg();
  const checkedVersions: string[] = [];
  let stageCalls = 0;

  const dryRun = await stageLauncherPackage(pkg, "10.3.0", {
    dryRun: true,
    lookup: () => Promise.resolve({ status: "absent" }),
    checkBinaries: (version) => {
      checkedVersions.push(version);
      return Promise.resolve({ allLive: true, missing: [] });
    },
    readTarball: () => Promise.resolve(bytes),
    stage: () => {
      stageCalls++;
      return Promise.reject(new Error("must not stage in dry-run"));
    },
    writeSummary: () => Promise.resolve(),
  });
  assert.equal(dryRun.kind, "dry-run");
  assert.deepEqual(checkedVersions, ["10.3.0"]);
  assert.equal(stageCalls, 0);
  assert.deepEqual(dryRun.notes, ["Dry run: skipped npm staging."]);

  const stagedSummaries: Array<{ outcomes: StageOutcome[]; notes?: string[] }> =
    [];
  const staged = await stageLauncherPackage(pkg, "10.3.0", {
    dryRun: false,
    lookup: () => Promise.resolve({ status: "absent" }),
    checkBinaries: (version) => {
      checkedVersions.push(version);
      return Promise.resolve({ allLive: true, missing: [] });
    },
    readTarball: () => Promise.resolve(bytes),
    stage: (item) => {
      stageCalls++;
      return Promise.resolve(receipt(item));
    },
    writeSummary: (outcomes, notes) => {
      stagedSummaries.push({ outcomes, notes });
      return Promise.resolve();
    },
  });
  assert.equal(staged.kind, "staged");
  assert.equal(stageCalls, 1);
  assert.deepEqual(checkedVersions, ["10.3.0", "10.3.0"]);
  assert.match(
    staged.notes[0] ?? "",
    /All four pinned binary packages \(`10\.3\.0`\)/,
  );
  assert.match(staged.logMessage, new RegExp(stageId));
  assert.deepEqual(stagedSummaries.at(-1)?.notes, staged.notes);

  const errorSummaries: Array<{ outcomes: StageOutcome[]; notes?: string[] }> =
    [];
  await assert.rejects(
    () =>
      stageLauncherPackage(pkg, "10.3.0", {
        dryRun: false,
        lookup: () => Promise.resolve({ status: "absent" }),
        checkBinaries: () => Promise.reject(new Error("HTTP 502")),
        readTarball: () => Promise.resolve(bytes),
        stage: () => Promise.reject(new Error("must not stage")),
        writeSummary: (outcomes, notes) => {
          errorSummaries.push({ outcomes, notes });
          return Promise.resolve();
        },
      }),
    /HTTP 502/,
  );
  assert.match(
    errorSummaries.at(-1)?.notes?.[0] ?? "",
    /Staging stopped: HTTP 502/,
  );
});
