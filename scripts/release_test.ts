import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertMainReleaseContext,
  createDeterministicTarGz,
  distTagFor,
  type GitHubRelease,
  hashes,
  isPendingStageConflict,
  lookupPublicVersion,
  type PackageRecord,
  packPackage,
  planDraftRelease,
  stageBinaryBatch,
  stageReceipt,
  verifyTarball,
  writeStageSummary,
} from "./release.ts";
import { TARGETS } from "./targets.ts";

const stageId = "01234567-89ab-4cde-8012-3456789abcde";

function binaryPackages(version = "10.3.0"): {
  packages: PackageRecord[];
  payloads: Map<string, Uint8Array>;
} {
  const payloads = new Map<string, Uint8Array>();
  const packages = TARGETS.map(({ packageName: name }) => {
    const data = new TextEncoder().encode(`payload:${name}@${version}`);
    payloads.set(name, data);
    return {
      name,
      version,
      filename: `${name.slice(1).replace("/", "-")}-${version}.tgz`,
      ...hashes(data),
    };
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

const receipt = (pkg: PackageRecord, id = stageId) =>
  JSON.stringify({ [pkg.name]: { ...pkg, stageId: id } });

const liveResponse = (pkg: PackageRecord, integrity = pkg.integrity) => ({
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

  for (const [status, body] of [
    [503, "Service Unavailable"],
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
        Promise.resolve(
          new Response(typeof body === "string" ? body : JSON.stringify(body), {
            status,
          }),
        ),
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
    const result = await stageBinaryBatch(packages, "10.3.0-build.1", {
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
          assert.ok(checkpoint.includes(at(ids, index - 1)));
          assert.ok(checkpoint.includes(prev.integrity));
        }
        commands.push({ program, args });
        if (index === 2) {
          throw new Error(
            "npm stage failed (1): npm error code E409 version already staged",
          );
        }
        return receipt(at(packages, index), at(ids, index++));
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
    assert.ok(summary.includes(at(packages, 2).name));
    assert.ok(summary.includes("Staged Packages"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stageBinaryBatch enforces target set/version, preflight and pre-stage hashes, live skips, and dryRun", async () => {
  const { packages, payloads } = binaryPackages("10.3.0");
  const forbiddenRun = () =>
    Promise.reject(new Error("must not invoke npm stage"));

  // Missing, duplicate, or mismatched-version target fails before any lookup.
  for (const invalidBatch of [
    packages.slice(1),
    [at(packages, 0), at(packages, 0), at(packages, 1), at(packages, 2)],
    [...packages.slice(0, 3), { ...at(packages, 3), version: "10.4.0" }],
  ]) {
    await assert.rejects(
      () => stageBinaryBatch(invalidBatch, "10.3.0", { dryRun: true }),
      /exactly one package per supported target/,
    );
  }

  // Corrupt last tarball fails preflight with zero lookups or npm writes.
  let lookupCount = 0;
  await assert.rejects(
    () =>
      stageBinaryBatch(packages, "10.3.0", {
        dryRun: false,
        lookup: () => {
          lookupCount++;
          return Promise.resolve({ status: "absent" });
        },
        readTarball: (pkg) =>
          Promise.resolve(
            pkg.name === at(packages, 3).name
              ? new TextEncoder().encode("corrupt-last")
              : getPayload(payloads, pkg.name),
          ),
        run: forbiddenRun,
      }),
    /Tarball changed/,
  );
  assert.equal(lookupCount, 0);

  // All live with matching integrity -> every target recorded as live, zero stage calls.
  const liveResult = await stageBinaryBatch(packages, "10.3.0", {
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
  const mismatch = await stageBinaryBatch(packages, "10.3.0", {
    dryRun: false,
    lookup: (pkg) => Promise.resolve(liveResponse(pkg, "sha512-different")),
    readTarball: (pkg) => Promise.resolve(getPayload(payloads, pkg.name)),
    run: forbiddenRun,
  });
  assert.match(mismatch.error?.message ?? "", /different bytes/);

  // Dry run -> every target recorded as dry-run, zero stage calls.
  const dryRun = await stageBinaryBatch(packages, "10.3.0", {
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

  // Tarball tampered during lookup (even for version 0.1.409) fails pre-stage as "error", never "pending-conflict".
  const { packages: pkgs409, payloads: payloads409 } =
    binaryPackages("0.1.409");
  let tamperedAfterLookup = false;
  const tampered = await stageBinaryBatch(pkgs409, "0.1.409", {
    dryRun: false,
    lookup: () => {
      tamperedAfterLookup = true;
      return Promise.resolve({ status: "absent" });
    },
    readTarball: (pkg) =>
      Promise.resolve(
        tamperedAfterLookup
          ? new TextEncoder().encode("tampered-mid-run")
          : getPayload(payloads409, pkg.name),
      ),
    run: forbiddenRun,
  });
  assert.match(tampered.error?.message ?? "", /Tarball changed/);
  assert.deepEqual(
    tampered.outcomes.map((o) => o.status),
    ["error"],
  );

  // Bad receipt (including stageId "409") stays "error" and stops before the next package.
  let badReceiptRuns = 0;
  const badReceipt = await stageBinaryBatch(pkgs409, "0.1.409", {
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
      stageBinaryBatch(packages, "10.3.0", {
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

test("packPackage reads disk identity, forbids scripts, and validates keyed/flat npm pack JSON", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-api-pack-guard-"));
  let ran = false;
  try {
    for (const [dirName, manifest] of [
      ["launcher", { name: "@deerdaily/bot-api", version: "0.1.0" }],
      [
        "binary",
        {
          name: "@deerdaily/bot-api-linux-x64",
          version: "10.3.0",
          os: ["linux"],
          cpu: ["x64"],
        },
      ],
    ] as const) {
      const dir = join(root, dirName);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ ...manifest, scripts: { postinstall: "echo nope" } }),
      );
      await assert.rejects(
        () =>
          packPackage(dir, root, () => {
            ran = true;
            return Promise.resolve("{}");
          }),
        /must not declare scripts/,
      );
    }
    assert.equal(ran, false);

    // Clean manifest works with both keyed and flat npm pack JSON and passes safety flags.
    const cleanDir = join(root, "clean");
    const cleanManifest = { name: "@deerdaily/bot-api", version: "0.1.0" };
    await mkdir(cleanDir, { recursive: true });
    await writeFile(
      join(cleanDir, "package.json"),
      JSON.stringify(cleanManifest),
    );
    const meta = {
      name: "@deerdaily/bot-api",
      version: "0.1.0",
      filename: "deerdaily-bot-api-0.1.0.tgz",
      integrity: "sha512-ok",
      shasum: "0".repeat(40),
    };
    let packArgs: string[] | undefined;
    for (const payload of [{ "@deerdaily/bot-api": meta }, meta]) {
      const packed = await packPackage(cleanDir, root, (_program, args) => {
        packArgs = args;
        return Promise.resolve(JSON.stringify(payload));
      });
      assert.equal(packed.name, meta.name);
      assert.equal(packed.version, meta.version);
      assert.equal(packed.filename, meta.filename);
    }
    assert.ok(packArgs?.includes("--ignore-scripts"));
    assert.ok(packArgs?.includes("--json"));

    // Rejects invalid JSON, identity mismatch, or missing pack metadata.
    for (const badOutput of [
      "{",
      JSON.stringify({ ...meta, name: "@deerdaily/wrong" }),
      JSON.stringify({ ...meta, version: "9.9.9" }),
      JSON.stringify({
        "@deerdaily/bot-api": {
          name: meta.name,
          version: meta.version,
          filename: meta.filename,
        },
      }),
    ]) {
      await assert.rejects(() =>
        packPackage(cleanDir, root, () => Promise.resolve(badOutput)),
      );
    }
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
      new Error("Release failed", { cause: new Error("E409 Conflict") }),
    ),
    true,
  );
  assert.equal(isPendingStageConflict("pending stage"), true);
  assert.equal(isPendingStageConflict("HTTP 4090"), false);
  assert.equal(isPendingStageConflict(new Error("ECONNRESET")), false);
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

  for (const [override, pattern] of [
    [{ draft: false }, /already published/],
    [{ target_commitish: "b".repeat(40) }, /Conflicting draft release/],
    [
      { assets: [{ name: "SHA256SUMS", digest: `sha256:${"9".repeat(64)}` }] },
      /different bytes/,
    ],
    [
      { assets: [{ name: "extra.bin", digest: `sha256:${"9".repeat(64)}` }] },
      /unexpected asset/,
    ],
  ] as const) {
    assert.throws(
      () => planDraftRelease({ ...matchingDraft, ...override }, expected),
      pattern,
    );
  }
});

test("createDeterministicTarGz produces identical bytes regardless of input key order", () => {
  const first = createDeterministicTarGz("LICENSES", {
    "b.txt": new TextEncoder().encode("second file\n"),
    "a.txt": new TextEncoder().encode("first file\n"),
  });
  const second = createDeterministicTarGz("LICENSES", {
    "a.txt": new TextEncoder().encode("first file\n"),
    "b.txt": new TextEncoder().encode("second file\n"),
  });
  assert.deepEqual(first, second);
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
  assert.deepEqual(
    assertMainReleaseContext(false, {
      ...validEnv(),
      GITHUB_RUN_ID: undefined,
    }),
    { commit, runUrl: undefined },
  );

  for (const oidcOverrides of [
    { ACTIONS_ID_TOKEN_REQUEST_URL: undefined },
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" },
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

  for (const [overrides, pattern] of [
    [{ CI: undefined }, /CI-only/],
    [{ GITHUB_ACTIONS: "false" }, /GitHub Actions/],
    [
      { GITHUB_REPOSITORY: "other/prebuilt-tg-bot-api" },
      /restricted to DeerDaily\/prebuilt-tg-bot-api/,
    ],
    [{ GITHUB_REF: "refs/heads/feature" }, /refs\/heads\/main/],
    [{ NPM_TOKEN: "npm_secret" }, /NPM_TOKEN must not be passed/],
    [{ NODE_AUTH_TOKEN: "npm_secret" }, /NODE_AUTH_TOKEN must not be passed/],
    [{ GITHUB_SHA: "a".repeat(39) }, /40-character GITHUB_SHA/],
    [{ GITHUB_SHA: "A".repeat(40) }, /40-character GITHUB_SHA/],
  ] as Array<[NodeJS.ProcessEnv, RegExp]>) {
    for (const dryRun of [false, true]) {
      assert.throws(
        () => assertMainReleaseContext(dryRun, { ...validEnv(), ...overrides }),
        pattern,
      );
    }
  }
});
