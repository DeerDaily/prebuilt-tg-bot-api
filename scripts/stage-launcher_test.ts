import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  hashes,
  type LookupResult,
  type StagedPackage,
  type StageOutcome,
  toStagedPackage,
} from "./release.ts";
import { stageLauncherPackage } from "./stage-launcher.ts";

const bytes = new TextEncoder().encode("launcher tarball payload");
const stageId = "01234567-89ab-4cde-8012-3456789abcde";
const expectedBinaries = [
  "@deerdaily/bot-api-linux-x64",
  "@deerdaily/bot-api-linux-arm64",
  "@deerdaily/bot-api-darwin-arm64",
  "@deerdaily/bot-api-win32-x64",
] as const;

function launcherPkg(version = "0.1.0"): StagedPackage {
  return toStagedPackage({
    name: "@deerdaily/bot-api",
    version,
    filename: `deerdaily-bot-api-${version}.tgz`,
    ...hashes(bytes),
  });
}

function receipt(pkg: StagedPackage, id = stageId): string {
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

  for (const missingName of expectedBinaries) {
    for (const dryRun of [false, true]) {
      const lookups: string[] = [];
      const summaries: Array<{ outcomes: StageOutcome[]; notes?: string[] }> =
        [];
      let ran = false;

      const decision = await stageLauncherPackage(pkg, "10.3.0", {
        dryRun,
        lookup: (item) => {
          lookups.push(`${item.name}@${item.version}`);
          if (item.name === pkg.name || item.name === missingName) {
            return Promise.resolve({ status: "absent" });
          }
          return Promise.resolve(
            liveEntry(item.name, item.version, "sha512-x"),
          );
        },
        readTarball: () => Promise.resolve(bytes),
        run: () => {
          ran = true;
          return Promise.reject(new Error("must not stage while blocked"));
        },
        writeSummary: (outcomes, notes) => {
          summaries.push({ outcomes, notes });
          return Promise.resolve();
        },
      });

      assert.equal(decision.kind, "blocked");
      assert.equal(ran, false);
      assert.deepEqual(lookups, [
        "@deerdaily/bot-api@0.1.0",
        ...expectedBinaries.map((name) => `${name}@10.3.0`),
      ]);
      assert.deepEqual(decision.outcomes, []);
      assert.ok(decision.notes.join("\n").includes(`${missingName}@10.3.0`));
      assert.deepEqual(summaries.at(-1)?.notes, decision.notes);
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
    let ran = false;
    const summaries: Array<{ outcomes: StageOutcome[]; notes?: string[] }> = [];

    const decision = await stageLauncherPackage(pkg, "10.3.0", {
      dryRun: false,
      lookup: (item) => {
        lookups.push(item.name);
        return Promise.resolve(liveEntry(item.name, item.version, integrity));
      },
      readTarball: () => Promise.resolve(bytes),
      run: () => {
        ran = true;
        return Promise.reject(new Error("must not stage live version"));
      },
      writeSummary: (outcomes, notes) => {
        summaries.push({ outcomes, notes });
        return Promise.resolve();
      },
    });

    assert.equal(decision.kind, "live-noop");
    assert.deepEqual(lookups, [pkg.name]);
    assert.equal(ran, false);
    const allNotes = decision.notes.join("\n");
    assert.match(allNotes, /already live on npm/);
    assert.equal(
      /Bump `packages\/launcher\/package\.json`/.test(allNotes),
      expectBumpReminder,
    );
    assert.deepEqual(summaries.at(-1)?.notes, decision.notes);
  }
});

test("stageLauncherPackage runs dry-run, stages through npm with exact args, and writes error summaries", async () => {
  const pkg = launcherPkg();
  const lookupAbsentLauncherAllLiveBinaries = (
    item: Pick<StagedPackage, "name" | "version">,
  ): Promise<LookupResult> =>
    Promise.resolve(
      item.name === pkg.name
        ? { status: "absent" }
        : liveEntry(item.name, item.version, "sha512-x"),
    );

  const dryRun = await stageLauncherPackage(pkg, "10.3.0", {
    dryRun: true,
    lookup: lookupAbsentLauncherAllLiveBinaries,
    readTarball: () => Promise.resolve(bytes),
    run: () => Promise.reject(new Error("must not stage in dry-run")),
    writeSummary: () => Promise.resolve(),
  });
  assert.equal(dryRun.kind, "dry-run");
  assert.equal(dryRun.outcomes[0]?.status, "dry-run");

  const commands: Array<{ program: string; args: string[] }> = [];
  const stagedSummaries: Array<{ outcomes: StageOutcome[]; notes?: string[] }> =
    [];
  const staged = await stageLauncherPackage(pkg, "10.3.0", {
    dryRun: false,
    lookup: lookupAbsentLauncherAllLiveBinaries,
    readTarball: () => Promise.resolve(bytes),
    run: (program, args) => {
      commands.push({ program, args });
      return Promise.resolve(receipt(pkg));
    },
    writeSummary: (outcomes, notes) => {
      stagedSummaries.push({ outcomes, notes });
      return Promise.resolve();
    },
  });
  assert.equal(staged.kind, "staged");
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0], {
    program: "npm",
    args: [
      "stage",
      "publish",
      join("dist", "packages", pkg.filename),
      "--registry",
      "https://registry.npmjs.org",
      "--access",
      "public",
      "--provenance",
      "--ignore-scripts",
      "--tag",
      "latest",
      "--json",
    ],
  });
  assert.ok(staged.logMessage.includes(stageId));
  assert.deepEqual(stagedSummaries.at(-1), {
    outcomes: [{ pkg, status: "staged", stageId }],
    notes: staged.notes,
  });

  const errorSummaries: Array<{ outcomes: StageOutcome[]; notes?: string[] }> =
    [];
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
          errorSummaries.push({ outcomes, notes });
          return Promise.resolve();
        },
      }),
    /HTTP 502/,
  );
  assert.match(
    errorSummaries.at(-1)?.notes?.join("\n") ?? "",
    /Staging stopped: HTTP 502/,
  );
});
