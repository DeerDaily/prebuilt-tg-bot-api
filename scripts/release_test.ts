import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { command } from "./command.ts";
import {
  assertMainReleaseContext,
  binaryPackageNames,
  checkPinnedBinariesLive,
  createDeterministicTarGz,
  distTagFor,
  type GitHubRelease,
  hashes,
  isPendingStageConflict,
  lookupPublicVersion,
  packPackage,
  planDraftRelease,
  type StagedPackage,
  stageBinaryBatch,
  stageReceipt,
  toStagedPackage,
  verifyTarball,
  writeStageSummary,
} from "./release.ts";

const stageId = "01234567-89ab-4cde-8012-3456789abcde";

function binaryPackages(version = "10.3.0"): {
  packages: StagedPackage[];
  payloads: Map<string, Uint8Array>;
} {
  const payloads = new Map<string, Uint8Array>();
  const packages = binaryPackageNames().map((name) => {
    const data = new TextEncoder().encode(`payload:${name}@${version}`);
    payloads.set(name, data);
    return toStagedPackage({
      name,
      version,
      filename: `${name.slice(1).replace("/", "-")}-${version}.tgz`,
      ...hashes(data),
    });
  });
  return { packages, payloads };
}

function at<T>(items: readonly T[], index: number): T {
  const value = items[index];
  assert.ok(value !== undefined, `Expected item at index ${index}`);
  return value;
}

function getPayload(
  payloads: Map<string, Uint8Array>,
  name: string,
): Uint8Array {
  const value = payloads.get(name);
  assert.ok(value !== undefined, `Missing payload for ${name}`);
  return value;
}

const receipt = (pkg: StagedPackage, id = stageId) =>
  JSON.stringify({ [pkg.name]: { ...pkg, stageId: id } });

const liveResponse = (pkg: StagedPackage, integrity = pkg.integrity) => ({
  status: "live" as const,
  data: { name: pkg.name, version: pkg.version, dist: { integrity } },
});

test("distTagFor selects latest for stable and build for -build.N", () => {
  assert.equal(distTagFor("10.3.0"), "latest");
  assert.equal(distTagFor("10.3.0-build.1"), "build");
  assert.throws(() => distTagFor("10.3.0-alpha.1"));
  assert.throws(() => distTagFor("latest"));
});

test("tarball verification and npm receipts reject any single-field tampering", () => {
  const { packages, payloads } = binaryPackages();
  const pkg = at(packages, 0);
  const bytes = getPayload(payloads, pkg.name);

  verifyTarball(pkg, bytes);
  assert.throws(() => verifyTarball(pkg, new TextEncoder().encode("changed")));
  assert.throws(() =>
    verifyTarball({ ...pkg, integrity: "sha512-wrong" }, bytes),
  );
  assert.throws(() => verifyTarball({ ...pkg, shasum: "0".repeat(40) }, bytes));

  assert.equal(stageReceipt(receipt(pkg), pkg), stageId);
  assert.equal(stageReceipt(JSON.stringify({ ...pkg, stageId }), pkg), stageId);

  // Mutate each receipt field independently so removing any single check fails.
  const base = {
    name: pkg.name,
    version: pkg.version,
    integrity: pkg.integrity,
    shasum: pkg.shasum,
    stageId,
  };
  for (const mutated of [
    { ...base, name: "@deerdaily/wrong" },
    { ...base, version: "99.0.0" },
    { ...base, integrity: "sha512-tampered" },
    { ...base, shasum: "0".repeat(40) },
    { ...base, stageId: "not-a-uuid" },
    { ...base, stageId: undefined },
  ]) {
    assert.throws(() =>
      stageReceipt(JSON.stringify({ [pkg.name]: mutated }), pkg),
    );
  }
  assert.throws(() => stageReceipt("not-json", pkg), /Invalid JSON/);
  assert.throws(() => stageReceipt("null", pkg), /expected a JSON object/);
});

test("lookupPublicVersion distinguishes confirmed 404, live 200, and registry errors", async () => {
  const pkg = binaryPackages("10.3.0").packages.find(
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
  // Reject non-200 2xx responses and malformed 200 registry metadata.
  for (const [status, body] of [
    [
      206,
      {
        name: pkg.name,
        version: pkg.version,
        dist: { integrity: pkg.integrity },
      },
    ],
    [200, { name: pkg.name, version: pkg.version, dist: { integrity: "" } }],
    [
      200,
      {
        name: "@deerdaily/other",
        version: pkg.version,
        dist: { integrity: pkg.integrity },
      },
    ],
    [
      200,
      { name: pkg.name, version: "9.9.9", dist: { integrity: pkg.integrity } },
    ],
  ] as const) {
    await assert.rejects(() =>
      lookupPublicVersion(pkg, () =>
        Promise.resolve(new Response(JSON.stringify(body), { status })),
      ),
    );
  }
});

test("stageBinaryBatch persists earlier receipts on pending conflict and passes exact npm stage args", async () => {
  const { packages, payloads } = binaryPackages("10.3.0-build.1");
  const root = await mkdtemp(join(tmpdir(), "bot-api-stage-batch-"));
  const summaryPath = join(root, "nested", "stage-summary.md");
  const commit = "a".repeat(40);
  const ids = [
    "01234567-89ab-4cde-8012-3456789abcd1",
    "01234567-89ab-4cde-8012-3456789abcd2",
  ] as const;
  const commands: Array<{ program: string; args: string[] }> = [];
  let index = 0;

  try {
    const result = await stageBinaryBatch(packages, {
      dryRun: false,
      packagesDir: "custom-packages",
      runUrl:
        "https://github.com/DeerDaily/prebuilt-tg-bot-api/actions/runs/42",
      lookup: () => Promise.resolve({ status: "absent" }),
      readTarball: (pkg) => Promise.resolve(getPayload(payloads, pkg.name)),
      run: async (program, args) => {
        // Verify earlier outcomes were persisted to disk BEFORE the next npm command runs.
        if (index > 0) {
          const checkpoint = await readFile(summaryPath, "utf8");
          const prev = at(packages, index - 1);
          assert.ok(checkpoint.includes(prev.name));
          assert.ok(checkpoint.includes(prev.version));
          assert.ok(checkpoint.includes(at(ids, index - 1)));
          assert.ok(checkpoint.includes(prev.integrity));
        }
        commands.push({ program, args });
        if (index === 2) {
          throw new Error(
            "npm stage failed (1): npm error code E409 version already staged",
          );
        }
        const pkg = at(packages, index);
        return receipt(pkg, at(ids, index++));
      },
      onOutcome: (outcomes) =>
        writeStageSummary(
          {
            title: "Binary packages stage summary",
            commit,
            dryRun: false,
            outcomes,
          },
          summaryPath,
        ),
    });

    assert.ok(result.error);
    assert.match(result.error.message, /Pending stage conflict/);
    assert.match(result.error.message, new RegExp(at(packages, 2).name));
    assert.match(result.error.message, /runs\/42/);
    assert.deepEqual(
      result.outcomes.map((o) => o.status),
      ["staged", "staged", "pending-conflict"],
    );
    assert.equal(commands.length, 3);
    assert.deepEqual(commands[0], {
      program: "npm",
      args: [
        "stage",
        "publish",
        join("custom-packages", at(packages, 0).filename),
        "--registry",
        "https://registry.npmjs.org",
        "--access",
        "public",
        "--provenance",
        "--ignore-scripts",
        "--tag",
        "build",
        "--json",
      ],
    });

    const summary = await readFile(summaryPath, "utf8");
    assert.ok(summary.includes(commit));
    assert.ok(summary.includes(ids[0]));
    assert.ok(summary.includes(ids[1]));
    assert.ok(summary.includes(at(packages, 0).integrity));
    assert.ok(summary.includes(at(packages, 1).integrity));
    assert.ok(summary.includes(at(packages, 2).name));
    assert.ok(summary.includes("Staged Packages"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stageBinaryBatch enforces full target set, skips identical live versions, fails on mismatch/tamper, and honors dryRun", async () => {
  const { packages, payloads } = binaryPackages("10.3.0");
  const forbiddenRun = () =>
    Promise.reject(new Error("must not invoke npm stage"));

  // Missing or duplicate target in the batch fails at the boundary.
  await assert.rejects(
    () => stageBinaryBatch(packages.slice(1), { dryRun: true }),
    /Expected 4 binary packages/,
  );
  await assert.rejects(
    () =>
      stageBinaryBatch(
        [at(packages, 0), at(packages, 0), at(packages, 1), at(packages, 2)],
        { dryRun: true },
      ),
    /exactly one package per supported target/,
  );

  // All live with matching integrity -> every target recorded as live, zero stage calls.
  const liveResult = await stageBinaryBatch(packages, {
    dryRun: false,
    lookup: (pkg) => Promise.resolve(liveResponse(pkg)),
    readTarball: (pkg) => Promise.resolve(getPayload(payloads, pkg.name)),
    run: forbiddenRun,
  });
  assert.equal(liveResult.error, undefined);
  assert.deepEqual(
    liveResult.outcomes.map((o) => [o.pkg.name, o.status]),
    packages.map((p) => [p.name, "live"]),
  );

  // Live with different bytes -> error, zero stage calls.
  const mismatch = await stageBinaryBatch(packages, {
    dryRun: false,
    lookup: (pkg) => Promise.resolve(liveResponse(pkg, "sha512-different")),
    readTarball: (pkg) => Promise.resolve(getPayload(payloads, pkg.name)),
    run: forbiddenRun,
  });
  assert.match(mismatch.error?.message ?? "", /different bytes/);

  // Dry run -> every target recorded as dry-run, zero stage calls.
  const dryRun = await stageBinaryBatch(packages, {
    dryRun: true,
    lookup: () => Promise.resolve({ status: "absent" }),
    readTarball: (pkg) => Promise.resolve(getPayload(payloads, pkg.name)),
    run: forbiddenRun,
  });
  assert.equal(dryRun.error, undefined);
  assert.deepEqual(
    dryRun.outcomes.map((o) => [o.pkg.name, o.status]),
    packages.map((p) => [p.name, "dry-run"]),
  );

  // Local verify failure (even for version 0.1.409) stays "error", never "pending-conflict".
  const { packages: pkgs409, payloads: payloads409 } =
    binaryPackages("0.1.409");
  const tampered = await stageBinaryBatch(pkgs409, {
    dryRun: false,
    lookup: () => Promise.resolve({ status: "absent" }),
    readTarball: () => Promise.resolve(new TextEncoder().encode("tampered")),
    run: forbiddenRun,
  });
  assert.match(tampered.error?.message ?? "", /Tarball changed/);
  assert.deepEqual(
    tampered.outcomes.map((o) => o.status),
    ["error"],
  );

  // Bad receipt (including stageId "409") stays "error" and stops before the next package.
  let badReceiptRuns = 0;
  const badReceipt = await stageBinaryBatch(pkgs409, {
    dryRun: false,
    lookup: () => Promise.resolve({ status: "absent" }),
    readTarball: (pkg) => Promise.resolve(getPayload(payloads409, pkg.name)),
    run: () => {
      badReceiptRuns++;
      return Promise.resolve(receipt(at(pkgs409, 0), "409"));
    },
  });
  assert.equal(badReceiptRuns, 1);
  assert.deepEqual(
    badReceipt.outcomes.map((o) => o.status),
    ["error"],
  );

  // Summary write error propagates directly rather than being classified as an npm error.
  const calls: string[][] = [];
  await assert.rejects(
    () =>
      stageBinaryBatch(packages, {
        dryRun: false,
        lookup: () => Promise.resolve({ status: "absent" }),
        readTarball: (pkg) => Promise.resolve(getPayload(payloads, pkg.name)),
        run: (_program, args) => {
          calls.push(args);
          return Promise.resolve(receipt(at(packages, 0)));
        },
        onOutcome: () => Promise.reject(new Error("summary disk full")),
      }),
    { message: "summary disk full" },
  );
  assert.equal(calls.length, 1);
  assert.ok(at(calls, 0).includes("latest"));
});

test("packPackage rejects manifests declaring scripts before invoking npm", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-api-pack-guard-"));
  let ran = false;
  try {
    for (const [dirName, manifest] of [
      [
        "launcher",
        {
          name: "@deerdaily/bot-api",
          version: "0.1.0",
        },
      ],
      [
        "binary",
        {
          name: "@deerdaily/bot-api-linux-x64",
          version: "10.3.0",
          os: ["linux"],
          cpu: ["x64"],
        },
      ],
    ] as Array<
      [string, { name: string; version: string; os?: string[]; cpu?: string[] }]
    >) {
      const dir = join(root, dirName);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ ...manifest, scripts: { postinstall: "echo nope" } }),
      );
      await assert.rejects(
        () =>
          packPackage(
            dir,
            root,
            manifest as Parameters<typeof packPackage>[2],
            () => {
              ran = true;
              return Promise.resolve("{}");
            },
          ),
        /must not declare scripts/,
      );
    }
    assert.equal(ran, false);

    // Clean manifest invokes npm pack with --ignore-scripts and --json.
    const cleanDir = join(root, "clean");
    const cleanManifest = { name: "@deerdaily/bot-api", version: "0.1.0" };
    await mkdir(cleanDir, { recursive: true });
    await writeFile(
      join(cleanDir, "package.json"),
      JSON.stringify(cleanManifest),
    );
    let packArgs: string[] | undefined;
    await packPackage(cleanDir, root, cleanManifest, (_program, args) => {
      packArgs = args;
      return Promise.resolve(
        JSON.stringify({
          "@deerdaily/bot-api": {
            filename: "deerdaily-bot-api-0.1.0.tgz",
            integrity: "sha512-ok",
            shasum: "0".repeat(40),
          },
        }),
      );
    });
    assert.ok(packArgs?.includes("--ignore-scripts"));
    assert.ok(packArgs?.includes("--json"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isPendingStageConflict recognizes 409/pending stage messages without false positives", () => {
  assert.equal(
    isPendingStageConflict(new Error("npm error code E409 Conflict")),
    true,
  );
  assert.equal(
    isPendingStageConflict(
      new Error("Release failed", {
        cause: new Error("E409 Conflict"),
      }),
    ),
    true,
  );
  assert.equal(isPendingStageConflict("pending stage"), true);
  assert.equal(isPendingStageConflict("HTTP 4090"), false);
  assert.equal(isPendingStageConflict(new Error("ECONNRESET")), false);
});

test("checkPinnedBinariesLive checks every binary target and propagates registry errors", async () => {
  const names = binaryPackageNames();
  const seen: string[] = [];
  const allLive = await checkPinnedBinariesLive("10.3.0", (pkg) => {
    seen.push(`${pkg.name}@${pkg.version}`);
    return Promise.resolve({
      status: "live",
      data: {
        name: pkg.name,
        version: pkg.version,
        dist: { integrity: "sha512-x" },
      },
    });
  });
  assert.deepEqual(allLive, []);
  assert.deepEqual(
    seen,
    names.map((n) => `${n}@10.3.0`),
  );

  // Every individual missing binary must be caught (catches skipped lookups).
  for (const missingName of names) {
    const missing = await checkPinnedBinariesLive("10.3.0", (pkg) =>
      Promise.resolve(
        pkg.name === missingName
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
    assert.deepEqual(missing, [`${missingName}@10.3.0`]);
  }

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
  const expected = {
    commit,
    runUrl:
      "https://github.com/DeerDaily/prebuilt-tg-bot-api/actions/runs/12345",
  };

  assert.deepEqual(assertMainReleaseContext(false, validEnv()), expected);
  for (const key of ["GITHUB_SERVER_URL", "GITHUB_RUN_ID"] as const) {
    assert.deepEqual(
      assertMainReleaseContext(false, { ...validEnv(), [key]: undefined }),
      { commit, runUrl: undefined },
    );
  }
  for (const dryRun of [false, true]) {
    assert.deepEqual(
      assertMainReleaseContext(dryRun, {
        ...validEnv(),
        NPM_TOKEN: "",
        NODE_AUTH_TOKEN: "",
      }),
      expected,
    );
  }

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
      expected,
    );
    assert.throws(
      () =>
        assertMainReleaseContext(false, { ...validEnv(), ...oidcOverrides }),
      /GitHub OIDC/,
    );
  }

  const rejectedGuards: Array<[NodeJS.ProcessEnv, RegExp]> = [
    [{ CI: undefined }, /CI-only/],
    [{ GITHUB_ACTIONS: "false" }, /GitHub Actions/],
    [
      { GITHUB_REPOSITORY: "other/prebuilt-tg-bot-api" },
      /restricted to DeerDaily\/prebuilt-tg-bot-api/,
    ],
    [{ GITHUB_REF: "refs/heads/feature" }, /refs\/heads\/main/],
    [{ GITHUB_REF: "refs/pull/42/merge" }, /refs\/heads\/main/],
    [{ NPM_TOKEN: "npm_secret" }, /NPM_TOKEN must not be passed/],
    [{ NODE_AUTH_TOKEN: "npm_secret" }, /NODE_AUTH_TOKEN must not be passed/],
    [{ GITHUB_SHA: undefined }, /40-character GITHUB_SHA/],
    [{ GITHUB_SHA: "a".repeat(39) }, /40-character GITHUB_SHA/],
    [{ GITHUB_SHA: "A".repeat(40) }, /40-character GITHUB_SHA/],
  ];
  for (const [overrides, pattern] of rejectedGuards) {
    for (const dryRun of [false, true]) {
      assert.throws(
        () => assertMainReleaseContext(dryRun, { ...validEnv(), ...overrides }),
        pattern,
      );
    }
  }
});
