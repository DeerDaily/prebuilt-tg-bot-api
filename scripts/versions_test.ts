import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { bump } from "./bump-upstream.ts";
import {
  checkVersions,
  expectedOptionalDependencies,
} from "./check-versions.ts";
import {
  checkActionlintConfigYaml,
  checkBuildWorkflowYaml,
  checkSmokeWorkflowYaml,
  checkWorkflowMatrices,
} from "./check-workflows.ts";
import {
  assertExactBinaryPins,
  parseUpstreamPin,
  readSourceLauncherManifest,
  readUpstreamPin,
} from "./manifests.ts";
import { TARGETS } from "./targets.ts";
import {
  compareBaseVersions,
  parseCmakeVersion,
  parseUpstreamVersion,
  validateVersionAdvance,
  versionParts,
} from "./versions.ts";

test("release metadata and workflow matrices stay in sync", async () => {
  await checkVersions();
  await checkWorkflowMatrices();
});

test("workflow matrix and gate checker catches wrong runners, duplicates, suppressed failures, and label drift", async () => {
  const buildYaml = await fs.readFile(
    ".github/workflows/build-binaries.yml",
    "utf8",
  );
  const smokeYaml = await fs.readFile(".github/workflows/smoke.yml", "utf8");
  const buildDoc = parse(buildYaml);
  const smokeDoc = parse(smokeYaml);

  // Reordering rows still passes.
  const reorderedSmoke = structuredClone(smokeDoc);
  reorderedSmoke.jobs.smoke.strategy.matrix.include.reverse();
  checkSmokeWorkflowYaml(stringify(reorderedSmoke));

  // Wrong runner for linux-arm64.
  const wrongArm = structuredClone(smokeDoc);
  wrongArm.jobs.smoke.strategy.matrix.include.find(
    (row: { target: string }) => row.target === "linux-arm64",
  ).runner = "ubuntu-24.04";
  assert.throws(
    () => checkSmokeWorkflowYaml(stringify(wrongArm)),
    /RUNNER_BY_TARGET/,
  );

  // Duplicate row, dropped smoke dependency, or continue-on-error on smoke.
  const dupBuild = structuredClone(buildDoc);
  dupBuild.jobs.build.strategy.matrix.include.push({
    ...dupBuild.jobs.build.strategy.matrix.include[0],
  });
  assert.throws(
    () => checkBuildWorkflowYaml(stringify(dupBuild)),
    /RUNNER_BY_TARGET/,
  );

  const droppedSmoke = structuredClone(buildDoc);
  droppedSmoke.jobs.stage.needs = ["build"];
  assert.throws(
    () => checkBuildWorkflowYaml(stringify(droppedSmoke)),
    /both build and smoke/,
  );

  const ignoredSmoke = structuredClone(smokeDoc);
  ignoredSmoke.jobs.smoke["continue-on-error"] = `\${{ true }}`;
  assert.throws(
    () => checkSmokeWorkflowYaml(stringify(ignoredSmoke)),
    /continue-on-error/,
  );

  const ignoredSmokeStep = structuredClone(smokeDoc);
  ignoredSmokeStep.jobs.smoke.steps[0]["continue-on-error"] = true;
  assert.throws(
    () => checkSmokeWorkflowYaml(stringify(ignoredSmokeStep)),
    /continue-on-error/,
  );

  const alwaysStage = structuredClone(buildDoc);
  alwaysStage.jobs.stage.if = "always()";
  assert.throws(
    () => checkBuildWorkflowYaml(stringify(alwaysStage)),
    /must not bypass/,
  );

  assert.throws(
    () =>
      checkActionlintConfigYaml(
        stringify({ "self-hosted-runner": { labels: ["blacksmith-stale"] } }),
      ),
    /scripts\/targets\.ts/,
  );
});

test("parseUpstreamPin and assertExactBinaryPins enforce immutable pins and exact binary versions", () => {
  const sha = "a".repeat(40);
  const pinJson = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      repository: "tdlib/telegram-bot-api",
      ref: sha,
      tag: null,
      version: "10.3.0",
      ...overrides,
    });
  parseUpstreamPin(pinJson());
  parseUpstreamPin(pinJson({ version: "10.3.0-build.2", tag: "v10.3" }));
  assert.throws(
    () => parseUpstreamPin("{", "bad.json"),
    /Invalid JSON in bad\.json/,
  );
  for (const bad of [
    { repository: "other/repo" },
    { ref: "master" },
    { version: "10.3.0-linux-x64" },
    { version: "latest" },
    { version: "01.2.3" },
    { version: "10.3.0-build.01" },
    { tag: "v10.4" },
  ]) {
    assert.throws(() => parseUpstreamPin(pinJson(bad), "bad.json"));
  }

  const validPins = expectedOptionalDependencies("10.3.0");
  assertExactBinaryPins(validPins, "10.3.0");
  // Reject caret range and missing non-host target pin.
  assert.throws(
    () =>
      assertExactBinaryPins(
        { ...validPins, [TARGETS[0].packageName]: "^10.3.0" },
        "10.3.0",
      ),
    /must pin exact version/,
  );
  const { [TARGETS[3].packageName]: _omitted, ...missingOne } = validPins;
  assert.throws(
    () => assertExactBinaryPins(missingOne, "10.3.0"),
    /must match TARGETS/,
  );
});

test("version advancement rejects rollback while preserving release rebuilds", () => {
  for (const [old, next] of [
    ["10.3.0", "10.2.9"],
    ["10.3.0-build.2", "10.3.0-build.1"],
    ["10.3.0-build.2", "10.3.0-build.2"],
  ] as const) {
    assert.throws(() => validateVersionAdvance(old, next));
  }
  for (const [old, next] of [
    ["10.3.0", "10.3.0-build.1"],
    ["10.3.0-build.2", "10.3.0-build.10"],
    ["10.3.0-build.2", "10.3.0"],
    ["10.3.0-build.2", "10.4.0"],
  ] as const) {
    validateVersionAdvance(old, next);
  }
});

test("parseUpstreamVersion and parseCmakeVersion validate canonical npm-safe versions without throwing", () => {
  assert.deepEqual(parseUpstreamVersion("v10.3"), {
    base: [10n, 3n, 0n],
    canonical: "10.3.0",
  });
  assert.deepEqual(parseUpstreamVersion("v9007199254740991.1"), {
    base: [9007199254740991n, 1n, 0n],
    canonical: "9007199254740991.1.0",
  });
  for (const invalid of [
    "",
    "latest",
    "v10",
    "v10.3.0-beta.1",
    "10.4.0.1",
    "v01.2",
    "10.03.0",
    "v9007199254740992.0",
  ]) {
    assert.equal(parseUpstreamVersion(invalid), undefined);
  }
  assert.throws(() => versionParts("9007199254740992.0.0"), /safe integer/);
  assert.throws(
    () => versionParts("10.3.0-build.9007199254740992"),
    /safe integer/,
  );

  assert.deepEqual(
    parseCmakeVersion("project(TelegramBotApi VERSION 10.4 LANGUAGES CXX)\n"),
    { base: [10n, 4n, 0n], canonical: "10.4.0" },
  );
  for (const unsupported of [
    "project(TelegramBotApi VERSION 10.4.0.1 LANGUAGES CXX)",
    "project(TelegramBotApi VERSION 10.4.0-beta.1 LANGUAGES CXX)",
    "project(OtherProject VERSION 10.4.0)",
  ]) {
    assert.equal(parseCmakeVersion(unsupported), undefined);
  }
  assert.equal(compareBaseVersions([10n, 3n, 0n], [10n, 3n, 0n]), 0);
  assert.ok(compareBaseVersions([10n, 2n, 9n], [10n, 3n, 0n]) < 0);
});

const bumpFiles = ["upstream.json", "packages/launcher/package.json"] as const;

async function bumpFixture() {
  const root = await fs.mkdtemp(join(tmpdir(), "bot-api-bump-"));
  for (const file of bumpFiles) {
    const destination = join(root, file);
    await fs.mkdir(dirname(destination), { recursive: true });
    await fs.copyFile(file, destination);
  }
  const pin = await readUpstreamPin(join(root, "upstream.json"));
  const [major, minor] = versionParts(pin.version).base;
  return {
    root,
    version: `${major}.${minor + 1n}.0`,
    tag: `v${major}.${minor + 1n}`,
  };
}

async function snapshot(root: string): Promise<string[]> {
  return await Promise.all(
    bumpFiles.map((file) => fs.readFile(join(root, file), "utf8")),
  );
}

test("checkVersions rejects hand-written optionalDependencies, runtime dependencies, scripts, or non-private source launcher", async () => {
  for (const [patch, pattern] of [
    [
      { optionalDependencies: { "@deerdaily/bot-api-linux-x64": "10.3.0" } },
      /scripts\/build-npm\.ts/,
    ],
    [{ dependencies: { yaml: "1.0.0" } }, /runtime dependencies/],
    [{ scripts: { postinstall: "echo no" } }, /scripts/],
    [{ private: false }, /private: true/],
  ] as const) {
    const { root } = await bumpFixture();
    try {
      const launcherPath = join(root, "packages/launcher/package.json");
      const manifest = JSON.parse(await fs.readFile(launcherPath, "utf8"));
      await fs.writeFile(
        launcherPath,
        JSON.stringify({ ...manifest, ...patch }),
        "utf8",
      );
      await assert.rejects(() => checkVersions(root), pattern);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("bump updates launcher patch and upstream pin, validates no-op and overflow, and rolls back on write failure", async (t) => {
  const { root, version, tag } = await bumpFixture();
  try {
    const launcherPath = join(root, "packages/launcher/package.json");
    const beforeLauncher = await readSourceLauncherManifest(launcherPath);
    const nextRef = "b".repeat(40);
    await bump(nextRef, version, tag, root);
    await checkVersions(root);

    const afterLauncher = await readSourceLauncherManifest(launcherPath);
    const [lMajor, lMinor, lPatch] = versionParts(beforeLauncher.version).base;
    assert.equal(afterLauncher.version, `${lMajor}.${lMinor}.${lPatch + 1n}`);
    assert.deepEqual(await readUpstreamPin(join(root, "upstream.json")), {
      repository: "tdlib/telegram-bot-api",
      ref: nextRef,
      tag,
      version,
    });

    // Idempotent no-op leaves files untouched.
    const once = await snapshot(root);
    await bump(nextRef, version, tag, root);
    assert.deepEqual(await snapshot(root), once);

    // Mid-bump failure writing upstream.json rolls back packages/launcher/package.json.
    const nextVersion = `${versionParts(version).base[0]}.${versionParts(version).base[1] + 1n}.0`;
    const originalWrite = fs.writeFile;
    let failedPin = false;
    t.mock.method(
      fs,
      "writeFile",
      async (...args: Parameters<typeof fs.writeFile>) => {
        if (String(args[0]).endsWith("upstream.json") && !failedPin) {
          failedPin = true;
          throw new Error("simulated disk failure");
        }
        return await originalWrite(...args);
      },
    );
    try {
      await assert.rejects(
        () => bump("c".repeat(40), nextVersion, null, root),
        (error: unknown) =>
          error instanceof AggregateError &&
          error.errors[0] instanceof Error &&
          /simulated disk failure/.test(error.errors[0].message),
      );
      assert.deepEqual(await snapshot(root), once);
    } finally {
      t.mock.restoreAll();
    }

    // Rejects launcher patch overflow before writing either file.
    await fs.writeFile(
      launcherPath,
      JSON.stringify({ ...afterLauncher, version: "0.1.9007199254740991" }),
      "utf8",
    );
    const overflowBefore = await snapshot(root);
    await assert.rejects(
      () => bump("c".repeat(40), nextVersion, null, root),
      /safe integer/,
    );
    assert.deepEqual(await snapshot(root), overflowBefore);

    // No-op path still rejects a corrupted launcher template.
    await fs.writeFile(
      launcherPath,
      JSON.stringify({ ...afterLauncher, private: false }),
      "utf8",
    );
    await assert.rejects(() => bump(nextRef, version, tag, root), /private/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
