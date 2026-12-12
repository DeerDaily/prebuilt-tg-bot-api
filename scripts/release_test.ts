import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { command } from "./command.ts";
import {
  assertMainReleaseContext,
  binaryPackageNames,
  checkPinnedBinariesLive,
  createDeterministicTarGz,
  createSummaryWriter,
  distTagFor,
  formatStageSummary,
  type GitHubRelease,
  hashes,
  isPendingStageConflict,
  lookupPublicVersion,
  planDraftRelease,
  type StagedPackage,
  type StageOutcome,
  stagePackages,
  stagePublishArgs,
  stageReceipt,
  verifyTarball,
  writeStageSummary,
} from "./release.ts";

const bytes = new TextEncoder().encode("test package payload");
const stageId = "01234567-89ab-4cde-8012-3456789abcde";

function binaryPackages(version = "10.3.0"): StagedPackage[] {
  return binaryPackageNames().map((name) => ({
    name,
    version,
    filename: `${name.slice(1).replace("/", "-")}.tgz`,
    ...hashes(bytes),
    tag: distTagFor(version),
  }));
}

function at<T>(items: readonly T[], index: number): T {
  const value = items[index];
  assert.ok(value !== undefined, `Expected item at index ${index}`);
  return value;
}

const receipt = (pkg: StagedPackage, id = stageId) =>
  JSON.stringify({ [pkg.name]: { ...pkg, stageId: id } });

const liveResponse = (pkg: StagedPackage, integrity = pkg.integrity) => ({
  status: "live" as const,
  data: {
    name: pkg.name,
    version: pkg.version,
    dist: { integrity },
  },
});

test("distTagFor selects latest for stable and build for -build.N", () => {
  assert.equal(distTagFor("10.3.0"), "latest");
  assert.equal(distTagFor("10.3.0-build.1"), "build");
  assert.throws(() => distTagFor("10.3.0-alpha.1"));
  assert.throws(() => distTagFor("latest"));
});

test("tarball verification and npm receipts reject changed bytes", () => {
  const pkg = at(binaryPackages(), 0);
  verifyTarball(pkg, bytes);
  assert.throws(() => verifyTarball(pkg, new TextEncoder().encode("changed")));
  assert.throws(() => verifyTarball({ ...pkg, shasum: "0".repeat(40) }, bytes));
  assert.equal(stageReceipt(receipt(pkg), pkg), stageId);
  assert.equal(stageReceipt(JSON.stringify({ ...pkg, stageId }), pkg), stageId);
  assert.throws(() =>
    stageReceipt(receipt({ ...pkg, ...hashes(new Uint8Array([1])) }), pkg),
  );
  assert.throws(() => stageReceipt("not-json", pkg), /Invalid JSON/);
  assert.throws(() => stageReceipt("null", pkg), /expected a JSON object/);
});

test("lookupPublicVersion distinguishes confirmed 404, live 200, and registry errors", async () => {
  const pkg = binaryPackages("10.3.0").find(
    ({ name }) => name === "@deerdaily/bot-api-linux-x64",
  );
  assert.ok(pkg);
  let requestedUrl: string | undefined;
  const absent = await lookupPublicVersion(pkg, (url) => {
    requestedUrl = String(url);
    return Promise.resolve(new Response("Not found", { status: 404 }));
  });
  assert.equal(
    requestedUrl,
    "https://registry.npmjs.org/%40deerdaily%2Fbot-api-linux-x64/10.3.0",
  );
  assert.deepEqual(absent, { status: "absent" });

  const live = await lookupPublicVersion(pkg, () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          name: pkg.name,
          version: pkg.version,
          dist: { integrity: pkg.integrity },
        }),
        { status: 200 },
      ),
    ),
  );
  assert.deepEqual(live, liveResponse(pkg));

  await assert.rejects(
    () =>
      lookupPublicVersion(pkg, () =>
        Promise.resolve(new Response("Service Unavailable", { status: 503 })),
      ),
    /HTTP 503/,
  );
});

test("stagePackages preserves earlier stage IDs and SHA-512 integrities when a later package has a pending conflict", async () => {
  const packages = binaryPackages();
  const snapshots: StageOutcome[][] = [];
  const ids = [
    "01234567-89ab-4cde-8012-3456789abcd1",
    "01234567-89ab-4cde-8012-3456789abcd2",
  ] as const;
  let index = 0;
  const result = await stagePackages(packages, {
    dryRun: false,
    runUrl: "https://github.com/DeerDaily/prebuilt-tg-bot-api/actions/runs/42",
    lookup: () => Promise.resolve({ status: "absent" }),
    readTarball: () => Promise.resolve(bytes),
    stage: (pkg) => {
      if (index === 2) {
        return Promise.reject(
          new Error(
            "npm stage failed (1): npm error code E409 version already staged",
          ),
        );
      }
      return Promise.resolve(receipt(pkg, at(ids, index++)));
    },
    onOutcome: (outcomes) => {
      snapshots.push(outcomes);
    },
  });
  assert.ok(result.error);
  assert.match(result.error.message, /Pending stage conflict/);
  assert.match(result.error.message, new RegExp(at(packages, 2).name));
  assert.match(result.error.message, /runs\/42/);
  assert.deepEqual(
    result.outcomes.map((outcome) => outcome.status),
    ["staged", "staged", "pending-conflict"],
  );
  assert.equal(at(result.outcomes, 0).stageId, ids[0]);
  assert.equal(at(result.outcomes, 1).stageId, ids[1]);
  assert.equal(snapshots.length, 3);

  const summary = formatStageSummary({
    title: "Binary packages stage summary",
    commit: "a".repeat(40),
    dryRun: false,
    outcomes: result.outcomes,
  });
  assert.match(summary, new RegExp(ids[0]));
  assert.match(summary, new RegExp(ids[1]));
  assert.match(
    summary,
    new RegExp(at(packages, 0).integrity.replace(/[+/=]/g, "\\$&")),
  );
  assert.match(summary, /Staged Packages/);
});

test("stagePackages skips identical live versions, stops on integrity mismatch, and honors dryRun", async () => {
  const packages = binaryPackages();
  let stageCalls = 0;

  const liveResult = await stagePackages(packages, {
    dryRun: false,
    lookup: (pkg) => Promise.resolve(liveResponse(pkg)),
    readTarball: () => Promise.resolve(bytes),
    stage: () => {
      stageCalls++;
      return Promise.reject(new Error("must not stage"));
    },
  });
  assert.equal(liveResult.error, undefined);
  assert.equal(stageCalls, 0);
  assert.ok(liveResult.outcomes.every((item) => item.status === "live"));

  const mismatchResult = await stagePackages(packages, {
    dryRun: false,
    lookup: (pkg) => Promise.resolve(liveResponse(pkg, "sha512-different")),
    readTarball: () => Promise.resolve(bytes),
    stage: () => {
      stageCalls++;
      return Promise.reject(new Error("must not stage"));
    },
  });
  assert.ok(mismatchResult.error);
  assert.match(mismatchResult.error.message, /different bytes/);
  assert.equal(stageCalls, 0);

  const dryRunResult = await stagePackages(packages, {
    dryRun: true,
    lookup: () => Promise.resolve({ status: "absent" }),
    readTarball: () => Promise.resolve(bytes),
    stage: () => {
      stageCalls++;
      return Promise.reject(new Error("must not stage in dry run"));
    },
  });
  assert.equal(dryRunResult.error, undefined);
  assert.equal(stageCalls, 0);
  assert.ok(dryRunResult.outcomes.every((item) => item.status === "dry-run"));
});

test("stagePackages verifies tarball bytes immediately before invoking stage", async () => {
  const pkg = at(binaryPackages(), 0);
  let stageCalls = 0;

  const tamperedResult = await stagePackages([pkg], {
    dryRun: false,
    lookup: () => Promise.resolve({ status: "absent" }),
    readTarball: () =>
      Promise.resolve(new TextEncoder().encode("tampered after pack")),
    stage: () => {
      stageCalls++;
      return Promise.reject(new Error("must not stage tampered tarball"));
    },
  });
  assert.ok(tamperedResult.error);
  assert.match(tamperedResult.error.message, /Tarball changed/);
  assert.equal(stageCalls, 0);
  assert.deepEqual(
    tamperedResult.outcomes.map((outcome) => outcome.status),
    ["error"],
  );

  const shasumMismatchResult = await stagePackages(
    [{ ...pkg, shasum: "0".repeat(40) }],
    {
      dryRun: false,
      lookup: () => Promise.resolve({ status: "absent" }),
      readTarball: () => Promise.resolve(bytes),
      stage: () => {
        stageCalls++;
        return Promise.reject(new Error("must not stage on shasum mismatch"));
      },
    },
  );
  assert.ok(shasumMismatchResult.error);
  assert.match(shasumMismatchResult.error.message, /Tarball changed/);
  assert.equal(stageCalls, 0);
});

test("stagePackages supports noop on live integrity mismatch and beforeStage gating", async () => {
  const packages = binaryPackages();
  const firstPkg = at(packages, 0);
  let stageCalls = 0;
  let beforeStageCalls = 0;

  const noopResult = await stagePackages([firstPkg], {
    dryRun: false,
    onLiveMismatch: "noop",
    lookup: (pkg) => Promise.resolve(liveResponse(pkg, "sha512-different")),
    readTarball: () => Promise.resolve(bytes),
    beforeStage: () => {
      beforeStageCalls++;
      return Promise.resolve(undefined);
    },
    stage: () => {
      stageCalls++;
      return Promise.reject(new Error("must not stage"));
    },
  });
  assert.equal(noopResult.error, undefined);
  assert.equal(noopResult.blocked, undefined);
  assert.equal(beforeStageCalls, 0);
  assert.equal(stageCalls, 0);
  assert.deepEqual(
    noopResult.outcomes.map((outcome) => outcome.status),
    ["live"],
  );
  assert.match(
    at(noopResult.outcomes, 0).detail ?? "",
    /version unchanged; no-op/,
  );

  const blockedNotes = ["Waiting for pinned binaries."];
  const blockedResult = await stagePackages([firstPkg], {
    dryRun: true,
    lookup: () => Promise.resolve({ status: "absent" }),
    readTarball: () => Promise.resolve(bytes),
    beforeStage: () => {
      beforeStageCalls++;
      return Promise.resolve(blockedNotes);
    },
    stage: () => {
      stageCalls++;
      return Promise.reject(new Error("must not stage"));
    },
  });
  assert.equal(blockedResult.error, undefined);
  assert.deepEqual(blockedResult.blocked, blockedNotes);
  assert.deepEqual(blockedResult.outcomes, []);
  assert.equal(beforeStageCalls, 1);
  assert.equal(stageCalls, 0);

  beforeStageCalls = 0;
  const passThroughResult = await stagePackages(packages, {
    dryRun: true,
    lookup: () => Promise.resolve({ status: "absent" }),
    readTarball: () => Promise.resolve(bytes),
    beforeStage: () => {
      beforeStageCalls++;
      return Promise.resolve(undefined);
    },
    stage: () => {
      stageCalls++;
      return Promise.reject(new Error("must not stage"));
    },
  });
  assert.equal(passThroughResult.error, undefined);
  assert.equal(passThroughResult.blocked, undefined);
  assert.equal(beforeStageCalls, 1);
  assert.equal(passThroughResult.outcomes.length, packages.length);

  const errorResult = await stagePackages([firstPkg], {
    dryRun: false,
    lookup: () => Promise.resolve({ status: "absent" }),
    readTarball: () => Promise.resolve(bytes),
    beforeStage: () => Promise.reject(new Error("HTTP 502")),
    stage: () => {
      stageCalls++;
      return Promise.reject(new Error("must not stage"));
    },
  });
  assert.ok(errorResult.error);
  assert.match(errorResult.error.message, /HTTP 502/);
  assert.deepEqual(
    errorResult.outcomes.map((outcome) => outcome.status),
    ["error"],
  );
  const firstError = at(errorResult.outcomes, 0);
  assert.equal(firstError.pkg.name, firstPkg.name);
  assert.match(firstError.detail ?? "", /HTTP 502/);
  assert.equal(stageCalls, 0);
});

test("isPendingStageConflict recognizes 409/pending stage messages without false positives", () => {
  assert.equal(
    isPendingStageConflict(new Error("npm error code E409 Conflict")),
    true,
  );
  assert.equal(
    isPendingStageConflict(new Error("A pending stage already exists")),
    true,
  );
  assert.equal(
    isPendingStageConflict(
      new Error("Release failed", {
        cause: new Error("npm stage failed", {
          cause: new Error("E409 Conflict"),
        }),
      }),
    ),
    true,
  );
  assert.equal(isPendingStageConflict("pending stage"), true);
  assert.equal(isPendingStageConflict("HTTP 4090"), false);
  assert.equal(
    isPendingStageConflict(new Error("ECONNRESET network timeout")),
    false,
  );
});

test("checkPinnedBinariesLive reports missing 404s cleanly and propagates registry errors", async () => {
  const allLive = await checkPinnedBinariesLive("10.3.0", (pkg) =>
    Promise.resolve({
      status: "live",
      data: {
        name: pkg.name,
        version: pkg.version,
        dist: { integrity: "sha512-x" },
      },
    }),
  );
  assert.deepEqual(allLive, { allLive: true, missing: [] });

  const partial = await checkPinnedBinariesLive("10.3.0", (pkg) =>
    Promise.resolve(
      pkg.name === "@deerdaily/bot-api-win32-x64"
        ? { status: "absent" }
        : {
            status: "live",
            data: {
              name: pkg.name,
              version: pkg.version,
              dist: { integrity: "sha512-x" },
            },
          },
    ),
  );
  assert.deepEqual(partial, {
    allLive: false,
    missing: ["@deerdaily/bot-api-win32-x64@10.3.0"],
  });

  await assert.rejects(
    () =>
      checkPinnedBinariesLive("10.3.0", () =>
        Promise.reject(new Error("HTTP 502")),
      ),
    /HTTP 502/,
  );
});

test("planDraftRelease creates missing drafts, reuses matching drafts, and refuses conflicts or published releases", () => {
  const commit = "a".repeat(40);
  const assets = {
    SHA256SUMS: "1".repeat(64),
    "LICENSES.tar.gz": "2".repeat(64),
  };
  const expected = { tag: "binaries-v10.3.0", commit, assets };

  assert.deepEqual(planDraftRelease(undefined, expected), {
    action: "create",
    missingAssets: ["LICENSES.tar.gz", "SHA256SUMS"],
  });

  const matchingDraft: GitHubRelease = {
    id: 1,
    tag_name: expected.tag,
    target_commitish: commit,
    draft: true,
    assets: [{ name: "SHA256SUMS", digest: `sha256:${assets.SHA256SUMS}` }],
  };
  assert.deepEqual(planDraftRelease(matchingDraft, expected), {
    action: "reuse-draft",
    missingAssets: ["LICENSES.tar.gz"],
  });

  assert.throws(
    () => planDraftRelease({ ...matchingDraft, draft: false }, expected),
    /already published/,
  );
  assert.throws(
    () =>
      planDraftRelease(
        { ...matchingDraft, target_commitish: "b".repeat(40) },
        expected,
      ),
    /Conflicting draft release/,
  );
  assert.throws(
    () =>
      planDraftRelease(
        {
          ...matchingDraft,
          assets: [{ name: "SHA256SUMS", digest: `sha256:${"9".repeat(64)}` }],
        },
        expected,
      ),
    /different bytes/,
  );
  assert.throws(
    () =>
      planDraftRelease(
        {
          ...matchingDraft,
          assets: [{ name: "extra.bin", digest: `sha256:${"9".repeat(64)}` }],
        },
        expected,
      ),
    /unexpected asset/,
  );
});

test("createDeterministicTarGz produces identical bytes across calls and extracts cleanly", async () => {
  const first = createDeterministicTarGz("LICENSES", {
    "b.txt": new TextEncoder().encode("second file\n"),
    "a.txt": new TextEncoder().encode("first file\n"),
  });
  const second = createDeterministicTarGz("LICENSES", {
    "a.txt": new TextEncoder().encode("first file\n"),
    "b.txt": new TextEncoder().encode("second file\n"),
  });
  assert.deepEqual(first, second);

  const root = await mkdtemp(join(tmpdir(), "bot-api-tar-test-"));
  try {
    const archive = join(root, "LICENSES.tar.gz");
    await writeFile(archive, first);
    await command("tar", ["-xzf", archive, "-C", root]);
    assert.equal(
      await readFile(join(root, "LICENSES", "a.txt"), "utf8"),
      "first file\n",
    );
    assert.equal(
      await readFile(join(root, "LICENSES", "b.txt"), "utf8"),
      "second file\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stagePublishArgs enforces provenance, ignore-scripts, public access, registry, and tag for latest and build", () => {
  const latestPkg = at(binaryPackages("10.3.0"), 0);
  assert.deepEqual(stagePublishArgs(latestPkg, "custom-packages"), [
    "stage",
    "publish",
    join("custom-packages", "deerdaily-bot-api-linux-x64.tgz"),
    "--registry",
    "https://registry.npmjs.org",
    "--access",
    "public",
    "--provenance",
    "--ignore-scripts",
    "--tag",
    "latest",
    "--json",
  ]);

  const buildPkg = at(binaryPackages("10.3.0-build.1"), 0);
  assert.deepEqual(stagePublishArgs(buildPkg), [
    "stage",
    "publish",
    join("dist", "packages", "deerdaily-bot-api-linux-x64.tgz"),
    "--registry",
    "https://registry.npmjs.org",
    "--access",
    "public",
    "--provenance",
    "--ignore-scripts",
    "--tag",
    "build",
    "--json",
  ]);
});

test("writeStageSummary and createSummaryWriter create parent directories and write formatted markdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-api-summary-test-"));
  const destination = join(root, "nested", "stage-summary.md");
  try {
    const pkg = at(binaryPackages(), 0);
    const options = {
      title: "Launcher package stage summary",
      commit: "a".repeat(40),
      dryRun: true,
      outcomes: [{ pkg, status: "dry-run" as const, detail: "would stage" }],
      notes: ["Dry run complete."],
    };
    await writeStageSummary(options, destination);
    assert.equal(
      await readFile(destination, "utf8"),
      formatStageSummary(options),
    );

    const writerDest = join(root, "writer", "stage-summary.md");
    const writeSummary = createSummaryWriter(
      {
        title: options.title,
        commit: options.commit,
        dryRun: options.dryRun,
      },
      writerDest,
    );
    await writeSummary(options.outcomes, options.notes);
    assert.equal(
      await readFile(writerDest, "utf8"),
      formatStageSummary(options),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("assertMainReleaseContext enforces CI, repo, main ref, SHA, forbidden tokens, and OIDC boundaries", () => {
  const commit = "a".repeat(40);
  const validEnv = (): NodeJS.ProcessEnv => ({
    CI: "true",
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "DeerDaily/prebuilt-tg-bot-api",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: commit,
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_RUN_ID: "12345",
  });

  assert.deepEqual(assertMainReleaseContext(false, validEnv()), {
    commit,
    runUrl:
      "https://github.com/DeerDaily/prebuilt-tg-bot-api/actions/runs/12345",
  });

  // runUrl is omitted if either GITHUB_SERVER_URL or GITHUB_RUN_ID is missing.
  assert.deepEqual(
    assertMainReleaseContext(false, {
      ...validEnv(),
      GITHUB_SERVER_URL: undefined,
    }),
    { commit, runUrl: undefined },
  );
  assert.deepEqual(
    assertMainReleaseContext(false, {
      ...validEnv(),
      GITHUB_RUN_ID: undefined,
    }),
    { commit, runUrl: undefined },
  );

  // Empty-string secret vars (how GitHub Actions expands unset secrets) are allowed.
  for (const dryRun of [false, true]) {
    assert.deepEqual(
      assertMainReleaseContext(dryRun, {
        ...validEnv(),
        NPM_TOKEN: "",
        NODE_AUTH_TOKEN: "",
      }),
      {
        commit,
        runUrl:
          "https://github.com/DeerDaily/prebuilt-tg-bot-api/actions/runs/12345",
      },
    );
  }

  // Dry run relaxes only OIDC, never the CI/ref/repo/token/SHA security guards.
  for (const oidcOverrides of [
    { ACTIONS_ID_TOKEN_REQUEST_URL: undefined },
    { ACTIONS_ID_TOKEN_REQUEST_URL: "" },
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined },
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" },
    {
      ACTIONS_ID_TOKEN_REQUEST_URL: undefined,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined,
    },
  ]) {
    assert.deepEqual(
      assertMainReleaseContext(true, { ...validEnv(), ...oidcOverrides }),
      {
        commit,
        runUrl:
          "https://github.com/DeerDaily/prebuilt-tg-bot-api/actions/runs/12345",
      },
    );
    assert.throws(
      () =>
        assertMainReleaseContext(false, { ...validEnv(), ...oidcOverrides }),
      /GitHub OIDC/,
    );
  }

  const rejectedGuards: Array<{
    name: string;
    overrides: NodeJS.ProcessEnv;
    pattern: RegExp;
  }> = [
    { name: "missing CI", overrides: { CI: undefined }, pattern: /CI-only/ },
    {
      name: "missing GITHUB_ACTIONS",
      overrides: { GITHUB_ACTIONS: "false" },
      pattern: /GitHub Actions/,
    },
    {
      name: "wrong GITHUB_REPOSITORY",
      overrides: { GITHUB_REPOSITORY: "other/prebuilt-tg-bot-api" },
      pattern: /restricted to DeerDaily\/prebuilt-tg-bot-api/,
    },
    {
      name: "feature branch GITHUB_REF",
      overrides: { GITHUB_REF: "refs/heads/feature" },
      pattern: /refs\/heads\/main/,
    },
    {
      name: "PR merge GITHUB_REF",
      overrides: { GITHUB_REF: "refs/pull/42/merge" },
      pattern: /refs\/heads\/main/,
    },
    {
      name: "forbidden NPM_TOKEN",
      overrides: { NPM_TOKEN: "npm_secret" },
      pattern: /NPM_TOKEN must not be passed/,
    },
    {
      name: "forbidden NODE_AUTH_TOKEN",
      overrides: { NODE_AUTH_TOKEN: "npm_secret" },
      pattern: /NODE_AUTH_TOKEN must not be passed/,
    },
    {
      name: "missing GITHUB_SHA",
      overrides: { GITHUB_SHA: undefined },
      pattern: /40-character GITHUB_SHA/,
    },
    {
      name: "short GITHUB_SHA",
      overrides: { GITHUB_SHA: "a".repeat(39) },
      pattern: /40-character GITHUB_SHA/,
    },
    {
      name: "uppercase GITHUB_SHA",
      overrides: { GITHUB_SHA: "A".repeat(40) },
      pattern: /40-character GITHUB_SHA/,
    },
  ];

  for (const { name, overrides, pattern } of rejectedGuards) {
    for (const dryRun of [false, true]) {
      assert.throws(
        () => assertMainReleaseContext(dryRun, { ...validEnv(), ...overrides }),
        pattern,
        `Expected ${name} to fail with dryRun=${dryRun}`,
      );
    }
  }
});
