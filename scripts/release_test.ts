import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readPackedPackages } from "./manifests.ts";
import {
  assertLauncherReleaseContext,
  assertMainReleaseContext,
  createDeterministicTarGz,
  createNpmStageWriter,
  createStageMode,
  distTagFor,
  type GitHubRelease,
  hashes,
  isPendingStageConflict,
  type LookupResult,
  lookupPublicVersion,
  type PackageRecord,
  packPackage,
  planDraftRelease,
  type StageMode,
  type StageOutcome,
  stageBinaryBatch,
  stageReceipt,
  verifyTarball,
  writeStageSummary,
} from "./release.ts";
import { TARGETS } from "./targets.ts";

const stageId = "01234567-89ab-4cde-8012-3456789abcde";

function at<T>(items: readonly T[], index: number): T {
  const value = items[index];
  assert.ok(value !== undefined, `Expected item at index ${index}`);
  return value;
}

function binaryPackages(version = "10.3.0") {
  const payloads = new Map<string, Uint8Array>();
  const packages: PackageRecord[] = TARGETS.map(({ packageName: name }) => {
    const data = new TextEncoder().encode(`payload:${name}@${version}`);
    payloads.set(name, data);
    return {
      name,
      version,
      filename: `${name.slice(1).replace("/", "-")}-${version}.tgz`,
      ...hashes(data),
    };
  });
  const payload = (name: string) => {
    const bytes = payloads.get(name);
    assert.ok(bytes, `Missing payload for ${name}`);
    return bytes;
  };
  const readTarball = (pkg: PackageRecord) =>
    Promise.resolve(payload(pkg.name));
  return { packages, payload, readTarball };
}

const receipt = (pkg: PackageRecord, id = stageId) =>
  JSON.stringify({ [pkg.name]: { ...pkg, stageId: id } });

const liveResponse = (
  pkg: Pick<PackageRecord, "name" | "version">,
  integrity: string,
): LookupResult => ({
  status: "live",
  data: { name: pkg.name, version: pkg.version, dist: { integrity } },
});

function createSpyWriter(
  handler?: (program: string, args: string[]) => Promise<string>,
) {
  const commands: Array<{ program: string; args: string[] }> = [];
  const stage = createNpmStageWriter((program, args) => {
    commands.push({ program, args });
    if (!handler) return Promise.reject(new Error("unexpected npm write"));
    return handler(program, args);
  });
  return { commands, stage };
}

test("distTagFor selects latest for stable and build for -build.N", () => {
  assert.equal(distTagFor("10.3.0"), "latest");
  assert.equal(distTagFor("10.3.0-build.1"), "build");
  assert.throws(() => distTagFor("10.3.0-alpha.1"));
  assert.throws(() => distTagFor("latest"));
});

test("tarball verification and npm receipts reject any single-field tampering", () => {
  const { packages, payload } = binaryPackages();
  const pkg = at(packages, 0);
  const bytes = payload(pkg.name);

  verifyTarball(pkg, bytes);
  assert.throws(() => verifyTarball(pkg, new TextEncoder().encode("changed")));
  assert.throws(() =>
    verifyTarball({ ...pkg, integrity: "sha512-wrong" }, bytes),
  );
  assert.throws(() => verifyTarball({ ...pkg, shasum: "0".repeat(40) }, bytes));

  assert.equal(stageReceipt(receipt(pkg), pkg), stageId);
  assert.equal(stageReceipt(JSON.stringify({ ...pkg, stageId }), pkg), stageId);

  const base = { ...pkg, stageId };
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
  assert.deepEqual(live, liveResponse(pkg, pkg.integrity));

  for (const [status, body] of [
    [503, "Service Unavailable"],
    [206, { ...pkg, dist: { integrity: pkg.integrity } }],
    [200, { ...pkg, dist: { integrity: "" } }],
    [
      200,
      { ...pkg, name: "@deerdaily/other", dist: { integrity: pkg.integrity } },
    ],
    [200, { ...pkg, version: "9.9.9", dist: { integrity: pkg.integrity } }],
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
  const { packages, readTarball } = binaryPackages("10.3.0-build.1");
  const root = await mkdtemp(join(tmpdir(), "bot-api-stage-batch-"));
  const summaryPath = join(root, "nested", "stage-summary.md");
  const commit = "a".repeat(40);
  const ids = [
    "01234567-89ab-4cde-8012-3456789abcd1",
    "01234567-89ab-4cde-8012-3456789abcd2",
  ] as const;
  let index = 0;
  let lastOutcomes: StageOutcome[] = [];
  const spy = createSpyWriter(async () => {
    if (index > 0) {
      const checkpoint = await readFile(summaryPath, "utf8");
      const prev = at(packages, index - 1);
      assert.ok(checkpoint.includes(prev.name));
      assert.ok(checkpoint.includes(at(ids, index - 1)));
      assert.ok(checkpoint.includes(prev.integrity));
    }
    if (index === 2) {
      throw new Error(
        "npm stage failed (1): npm error code E409 version already staged",
      );
    }
    return receipt(at(packages, index), at(ids, index++));
  });

  try {
    await assert.rejects(
      () =>
        stageBinaryBatch(packages, "10.3.0-build.1", {
          dryRun: false,
          stage: spy.stage,
          packagesDir: "custom-packages",
          runUrl:
            "https://github.com/DeerDaily/prebuilt-tg-bot-api/actions/runs/42",
          lookup: () => Promise.resolve({ status: "absent" }),
          readTarball,
          writeSummary: (outcomes, notes) => {
            lastOutcomes = outcomes;
            return writeStageSummary(
              {
                title: "Binary packages stage summary",
                commit,
                dryRun: false,
                outcomes,
                notes,
              },
              summaryPath,
            );
          },
        }),
      (error: unknown) =>
        error instanceof Error &&
        /Pending stage conflict/.test(error.message) &&
        error.message.includes(at(packages, 2).name) &&
        /runs\/42/.test(error.message),
    );

    assert.deepEqual(
      lastOutcomes.map((o) => o.status),
      ["staged", "staged", "pending-conflict"],
    );
    assert.equal(spy.commands.length, 3);
    assert.deepEqual(spy.commands[0], {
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

test("stageBinaryBatch enforces target set, preflight/pre-stage hashes, dryRun without writer, live skips, and summary errors", async () => {
  const { packages, readTarball } = binaryPackages("10.3.0");

  // Type boundary and production mode factory: dryRun: true forbids a writer and performs zero commands,
  // while dryRun: false verifies and stages from the same custom packagesDir on disk.
  const factoryCalls: Array<{ program: string; args: string[] }> = [];
  const factoryRun = (program: string, args: string[]) => {
    factoryCalls.push({ program, args });
    const targetName = args[2] ?? "";
    const matched = packages.find((p) => targetName.endsWith(p.filename));
    assert.ok(matched, `Unexpected tarball path: ${targetName}`);
    return Promise.resolve(receipt(matched));
  };
  const dryMode: StageMode = createStageMode(true, factoryRun);
  assert.equal(dryMode.dryRun, true);
  // @ts-expect-error dryRun mode must not accept a stage writer
  const invalidDryMode: StageMode = {
    dryRun: true,
    stage: createSpyWriter().stage,
  };
  void invalidDryMode;

  const diskDir = await mkdtemp(join(tmpdir(), "bot-api-stage-disk-"));
  try {
    for (const pkg of packages) {
      await writeFile(join(diskDir, pkg.filename), await readTarball(pkg));
    }
    const dryDisk = await stageBinaryBatch(packages, "10.3.0", {
      ...dryMode,
      packagesDir: diskDir,
      lookup: () => Promise.resolve({ status: "absent" }),
    });
    assert.equal(factoryCalls.length, 0);
    assert.deepEqual(
      dryDisk.map((o) => o.status),
      packages.map(() => "dry-run"),
    );

    const realDisk = await stageBinaryBatch(packages, "10.3.0", {
      ...createStageMode(false, factoryRun),
      packagesDir: diskDir,
      lookup: () => Promise.resolve({ status: "absent" }),
    });
    assert.equal(factoryCalls.length, packages.length);
    assert.equal(
      factoryCalls[0]?.args[2],
      join(diskDir, at(packages, 0).filename),
    );
    assert.deepEqual(
      realDisk.map((o) => o.status),
      packages.map(() => "staged"),
    );
  } finally {
    await rm(diskDir, { recursive: true, force: true });
  }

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
  const corruptSpy = createSpyWriter();
  await assert.rejects(
    () =>
      stageBinaryBatch(packages, "10.3.0", {
        dryRun: false,
        stage: corruptSpy.stage,
        lookup: () => {
          lookupCount++;
          return Promise.resolve({ status: "absent" });
        },
        readTarball: (pkg) =>
          pkg.name === at(packages, 3).name
            ? Promise.resolve(new TextEncoder().encode("corrupt-last"))
            : readTarball(pkg),
      }),
    /Tarball changed/,
  );
  assert.equal(lookupCount, 0);
  assert.equal(corruptSpy.commands.length, 0);

  // All live with matching integrity -> every target recorded as live, zero stage calls.
  const liveSpy = createSpyWriter();
  const byName = new Map(packages.map((p) => [p.name, p]));
  const liveOutcomes = await stageBinaryBatch(packages, "10.3.0", {
    dryRun: false,
    stage: liveSpy.stage,
    lookup: (pkg) => {
      const record = byName.get(pkg.name);
      assert.ok(record);
      return Promise.resolve(liveResponse(pkg, record.integrity));
    },
    readTarball,
  });
  assert.equal(liveSpy.commands.length, 0);
  assert.deepEqual(
    liveOutcomes.map((o) => [o.pkg.name, o.status]),
    packages.map((p) => [p.name, "live"]),
  );

  // Live with different bytes -> error, zero stage calls.
  const mismatchSpy = createSpyWriter();
  await assert.rejects(
    () =>
      stageBinaryBatch(packages, "10.3.0", {
        dryRun: false,
        stage: mismatchSpy.stage,
        lookup: (pkg) => Promise.resolve(liveResponse(pkg, "sha512-different")),
        readTarball,
      }),
    /different bytes/,
  );
  assert.equal(mismatchSpy.commands.length, 0);

  // Dry run -> every target recorded as dry-run (no writer constructed).
  const dryOutcomes = await stageBinaryBatch(packages, "10.3.0", {
    dryRun: true,
    lookup: () => Promise.resolve({ status: "absent" }),
    readTarball,
  });
  assert.deepEqual(
    dryOutcomes.map((o) => [o.pkg.name, o.status]),
    packages.map((p) => [p.name, "dry-run"]),
  );

  // Mid-run tampering, bad receipt, and non-conflict network error mentioning 0.1.409
  // must stay status "error" (never "pending-conflict").
  const { packages: pkgs409, readTarball: read409 } = binaryPackages("0.1.409");
  let tamperedAfterLookup = false;
  let recordedStatuses: string[] = [];
  const tamperSpy = createSpyWriter();
  await assert.rejects(
    () =>
      stageBinaryBatch(pkgs409, "0.1.409", {
        dryRun: false,
        stage: tamperSpy.stage,
        lookup: () => {
          tamperedAfterLookup = true;
          return Promise.resolve({ status: "absent" });
        },
        readTarball: (pkg) =>
          tamperedAfterLookup
            ? Promise.resolve(new TextEncoder().encode("tampered-mid-run"))
            : read409(pkg),
        writeSummary: (outcomes) => {
          recordedStatuses = outcomes.map((o) => o.status);
        },
      }),
    /Tarball changed/,
  );
  assert.equal(tamperSpy.commands.length, 0);
  assert.deepEqual(recordedStatuses, ["error"]);

  for (const handler of [
    () => Promise.resolve(receipt(at(pkgs409, 0), "409")),
    () =>
      Promise.reject(
        new Error(
          "npm stage failed (1): ECONNRESET @deerdaily/bot-api@0.1.409",
        ),
      ),
  ]) {
    recordedStatuses = [];
    const spy = createSpyWriter(handler);
    await assert.rejects(() =>
      stageBinaryBatch(pkgs409, "0.1.409", {
        dryRun: false,
        stage: spy.stage,
        lookup: () => Promise.resolve({ status: "absent" }),
        readTarball: read409,
        writeSummary: (outcomes) => {
          recordedStatuses = outcomes.map((o) => o.status);
        },
      }),
    );
    assert.equal(spy.commands.length, 1);
    assert.deepEqual(recordedStatuses, ["error"]);
  }

  // Summary write error propagates directly rather than being classified as an npm error.
  const summarySpy = createSpyWriter(() =>
    Promise.resolve(receipt(at(packages, 0))),
  );
  await assert.rejects(
    () =>
      stageBinaryBatch(packages, "10.3.0", {
        dryRun: false,
        stage: summarySpy.stage,
        lookup: () => Promise.resolve({ status: "absent" }),
        readTarball,
        writeSummary: () => Promise.reject(new Error("summary disk full")),
      }),
    { message: "summary disk full" },
  );
  assert.equal(summarySpy.commands.length, 1);
  assert.ok(summarySpy.commands[0]?.args.includes("latest"));
});

test("packPackage reads disk identity, forbids scripts, and validates keyed/flat npm pack JSON", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-api-pack-guard-"));
  let ran = false;
  try {
    const badDir = join(root, "bad");
    await mkdir(badDir, { recursive: true });
    await writeFile(
      join(badDir, "package.json"),
      JSON.stringify({
        name: "@deerdaily/bot-api",
        version: "0.1.0",
        scripts: { postinstall: "echo nope" },
      }),
    );
    await assert.rejects(
      () =>
        packPackage(badDir, root, () => {
          ran = true;
          return Promise.resolve("{}");
        }),
      /must not declare scripts/,
    );
    assert.equal(ran, false);

    const cleanDir = join(root, "clean");
    await mkdir(cleanDir, { recursive: true });
    await writeFile(
      join(cleanDir, "package.json"),
      JSON.stringify({ name: "@deerdaily/bot-api", version: "0.1.0" }),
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
      assert.equal(packed.filename, meta.filename);
    }
    assert.ok(packArgs?.includes("--ignore-scripts"));
    assert.ok(packArgs?.includes("--json"));

    for (const badOutput of [
      "{",
      JSON.stringify({ ...meta, name: "@deerdaily/wrong" }),
      JSON.stringify({ ...meta, version: "9.9.9" }),
      JSON.stringify({
        "@deerdaily/bot-api": { name: meta.name, version: meta.version },
      }),
    ]) {
      await assert.rejects(() =>
        packPackage(cleanDir, root, () => Promise.resolve(badOutput)),
      );
    }

    // readPackedPackages rejects mismatched or empty nested manifest identity.
    const badPackagesPath = join(root, "packages.json");
    await writeFile(
      badPackagesPath,
      JSON.stringify([{ ...meta, manifest: {} }]),
    );
    await assert.rejects(
      () => readPackedPackages(badPackagesPath),
      /package name mismatch/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isPendingStageConflict recognizes explicit conflict diagnostics without bare-409 false positives", () => {
  assert.equal(
    isPendingStageConflict(new Error("npm error code E409 Conflict")),
    true,
  );
  assert.equal(
    isPendingStageConflict(
      new Error("Release failed", { cause: new Error("HTTP 409 Conflict") }),
    ),
    true,
  );
  assert.equal(isPendingStageConflict("pending stage"), true);
  assert.equal(
    isPendingStageConflict(
      new Error("npm stage failed (1): ECONNRESET @deerdaily/bot-api@0.1.409"),
    ),
    false,
  );
  assert.equal(isPendingStageConflict("EEXIST File already exists"), false);
  assert.equal(
    isPendingStageConflict(
      "403 cannot publish over previously published versions",
    ),
    false,
  );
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

function validEnv() {
  return {
    CI: "true",
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "DeerDaily/prebuilt-tg-bot-api",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: "a".repeat(40),
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
    GITHUB_SERVER_URL: "https://github.com",
    GITHUB_RUN_ID: "12345",
  };
}

test("assertMainReleaseContext enforces CI, repo, main ref, SHA, forbidden tokens, and OIDC boundaries", () => {
  const commit = validEnv().GITHUB_SHA;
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

test("launcher staging requires the exact version tag, with main allowed only for dry runs", () => {
  const main = validEnv();
  assert.throws(
    () =>
      assertLauncherReleaseContext("01.0.0", false, {
        ...main,
        GITHUB_REF: "refs/tags/v01.0.0",
      }),
    /canonical/,
  );
  const env = { ...main, GITHUB_REF: "refs/tags/v0.1.0" };
  assert.equal(
    assertLauncherReleaseContext("0.1.0", true, main).commit,
    env.GITHUB_SHA,
  );
  assert.throws(
    () => assertLauncherReleaseContext("0.1.0", false, main),
    /refs\/tags\/v0\.1\.0/,
  );
  for (const dryRun of [true, false]) {
    assert.equal(
      assertLauncherReleaseContext("0.1.0", dryRun, env).commit,
      env.GITHUB_SHA,
    );
    assert.throws(
      () => assertMainReleaseContext(dryRun, env),
      /refs\/heads\/main/,
    );
    for (const ref of [
      "refs/heads/v0.1.0",
      "refs/tags/binaries-v0.1.0",
      "refs/tags/launcher-v0.1.0",
      "refs/tags/v0.1.1",
    ]) {
      assert.throws(
        () =>
          assertLauncherReleaseContext("0.1.0", dryRun, {
            ...env,
            GITHUB_REF: ref,
          }),
        /refs\/tags\/v0\.1\.0/,
      );
    }
  }
});
