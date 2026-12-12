import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { bump, validatePin } from "./bump-upstream.ts";
import { checkVersions } from "./check-versions.ts";
import {
  checkBuildWorkflowYaml,
  checkSmokeWorkflowYaml,
  checkWorkflowMatrices,
} from "./check-workflows.ts";
import {
  readBinaryManifest,
  readLauncherManifest,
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

test("release metadata and launcher dependency pin stay in sync", () =>
  checkVersions());

test("workflow matrices stay in sync with supported targets", () =>
  checkWorkflowMatrices());

test("workflow matrix checks validate named jobs, target sets, runners, and dependencies", async () => {
  const validTargets = TARGETS.map((target) => target.id);
  const renderMatrixRows = (targets: readonly string[]) =>
    targets
      .map((target) => `          - target: ${target}\n            runner: r`)
      .join("\n");
  const renderBuild = (targets: readonly string[], extra = "") =>
    [
      "jobs:",
      "  build:",
      `    runs-on: \${{ matrix.runner }}`,
      "    strategy:",
      "      matrix:",
      "        include:",
      renderMatrixRows(targets),
      extra,
      "  smoke:",
      "    needs: build",
      "    uses: ./.github/workflows/smoke.yml",
      "  stage:",
      "    needs: [build, smoke]",
      "",
    ].join("\n");
  const renderSmoke = (targets: readonly string[], extra = "") =>
    [
      "jobs:",
      "  smoke:",
      `    runs-on: \${{ matrix.runner }}`,
      "    strategy:",
      "      matrix:",
      "        include:",
      renderMatrixRows(targets),
      extra,
      "",
    ].join("\n");

  checkBuildWorkflowYaml(renderBuild(validTargets));
  checkSmokeWorkflowYaml(renderSmoke(validTargets));

  // Decoy matrix inside a step shell script must fail on missing strategy even with valid runs-on.
  assert.throws(
    () =>
      checkSmokeWorkflowYaml(
        [
          "jobs:",
          "  smoke:",
          `    runs-on: \${{ matrix.runner }}`,
          "    steps:",
          "      - run: |",
          "          matrix:",
          "            include:",
          ...validTargets.map((t) => `              - target: ${t}`),
          "",
        ].join("\n"),
      ),
    /jobs\.smoke\.strategy/,
  );

  // Extra matrix keys/exclusions, duplicate YAML keys, missing/dynamic fields, and broken wiring fail.
  assert.throws(
    () =>
      checkSmokeWorkflowYaml(
        renderSmoke(validTargets).replace(
          `runs-on: \${{ matrix.runner }}`,
          "runs-on: ubuntu-24.04",
        ),
      ),
    /runs-on/,
  );
  assert.throws(
    () =>
      checkSmokeWorkflowYaml(
        renderSmoke(validTargets).replace("            runner: r\n", ""),
      ),
    /\.runner/,
  );
  assert.throws(
    () =>
      checkSmokeWorkflowYaml(
        renderSmoke(
          validTargets,
          "        exclude:\n          - target: linux-x64",
        ),
      ),
    /only include/,
  );
  assert.throws(
    () =>
      checkSmokeWorkflowYaml(
        renderSmoke(validTargets).replace(
          "target: linux-x64",
          "target: linux-x64\n            target: linux-arm64",
        ),
      ),
    /unique/i,
  );
  assert.throws(
    () =>
      checkSmokeWorkflowYaml(
        renderSmoke([`\${{ inputs.target }}`, ...validTargets.slice(1)]),
      ),
    /literal non-empty string/,
  );
  assert.throws(
    () =>
      checkBuildWorkflowYaml(
        renderBuild(validTargets).replace(
          "uses: ./.github/workflows/smoke.yml",
          "uses: ./.github/workflows/other.yml",
        ),
      ),
    /smoke\.yml/,
  );
  assert.throws(
    () =>
      checkBuildWorkflowYaml(
        renderBuild(validTargets).replace("needs: build", "needs: lint"),
      ),
    /jobs\.smoke must depend on build/,
  );
  for (const brokenNeeds of ["needs: [build]", "needs: [smoke]"]) {
    assert.throws(
      () =>
        checkBuildWorkflowYaml(
          renderBuild(validTargets).replace(
            "needs: [build, smoke]",
            brokenNeeds,
          ),
        ),
      /both build and smoke/,
    );
  }

  // Missing, extra, or duplicate targets fail in both build-binaries.yml and smoke.yml.
  const mutations: Array<[string, string[], RegExp]> = [
    ["missing target", validTargets.slice(1), /must match TARGETS/],
    ["extra target", [...validTargets, "freebsd-x64"], /must match TARGETS/],
    [
      "duplicate target",
      [...validTargets, TARGETS[0].id],
      /Duplicate target entries/,
    ],
  ];
  for (const mutatedWorkflow of [
    ".github/workflows/build-binaries.yml",
    ".github/workflows/smoke.yml",
  ] as const) {
    for (const [label, targets, pattern] of mutations) {
      const root = await fs.mkdtemp(join(tmpdir(), "bot-api-matrix-"));
      try {
        await fs.mkdir(join(root, ".github/workflows"), { recursive: true });
        await fs.writeFile(
          join(root, ".github/workflows/build-binaries.yml"),
          renderBuild(
            mutatedWorkflow.endsWith("build-binaries.yml")
              ? targets
              : validTargets,
          ),
          "utf8",
        );
        await fs.writeFile(
          join(root, ".github/workflows/smoke.yml"),
          renderSmoke(
            mutatedWorkflow.endsWith("smoke.yml") ? targets : validTargets,
          ),
          "utf8",
        );
        await assert.rejects(
          () => checkWorkflowMatrices(root),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, pattern);
            assert.ok(error.message.includes(mutatedWorkflow));
            return true;
          },
          `${mutatedWorkflow}: ${label}`,
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  }
});

test("validatePin requires a commit SHA, a valid binary version, and a matching tag when supplied", () => {
  const sha = "a".repeat(40);
  validatePin(sha, "10.3.0", null);
  validatePin(sha, "10.3.0-build.2", "v10.3");
  assert.throws(() => validatePin("master", "10.3.0", null));
  assert.throws(() => validatePin(sha, "10.3.0-linux-x64", null));
  assert.throws(() => validatePin(sha, "latest", null));
  for (const version of ["01.2.3", "1.02.3", "1.2.03", "10.3.0-build.01"]) {
    assert.throws(() => validatePin(sha, version, null));
  }
  assert.throws(() => validatePin(sha, "10.3.0", "v10.4"), /does not match/);
});

test("version advancement rejects rollback while preserving release rebuilds", () => {
  for (const [old, next] of [
    ["10.3.0", "10.2.9"],
    ["10.3.0-build.2", "10.3.0-build.1"],
    ["10.3.0-build.2", "10.3.0-build.2"],
  ] as const)
    assert.throws(() => validateVersionAdvance(old, next));
  for (const [old, next] of [
    ["10.3.0", "10.3.0-build.1"],
    ["10.3.0-build.2", "10.3.0-build.10"],
    ["10.3.0-build.2", "10.3.0"],
    ["10.3.0-build.2", "10.4.0"],
  ] as const)
    validateVersionAdvance(old, next);
});

test("parseUpstreamVersion and parseCmakeVersion validate canonical npm-safe versions without throwing", () => {
  assert.deepEqual(parseUpstreamVersion("v10.3"), {
    base: [10n, 3n, 0n],
    canonical: "10.3.0",
  });
  assert.deepEqual(parseUpstreamVersion("10.3.2"), {
    base: [10n, 3n, 2n],
    canonical: "10.3.2",
  });
  assert.deepEqual(parseUpstreamVersion("0.0.0"), {
    base: [0n, 0n, 0n],
    canonical: "0.0.0",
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
    "10.3.01",
    "vv10.3",
    "v9007199254740992.0",
    "1.9007199254740992.0",
  ]) {
    assert.equal(parseUpstreamVersion(invalid), undefined);
  }
  assert.throws(() => versionParts("9007199254740992.0.0"), /safe integer/);
  assert.throws(
    () => versionParts("10.3.0-build.9007199254740992"),
    /safe integer/,
  );

  assert.deepEqual(
    parseCmakeVersion("project(TelegramBotApi VERSION 10.4.0 LANGUAGES CXX)\n"),
    { base: [10n, 4n, 0n], canonical: "10.4.0" },
  );
  assert.deepEqual(
    parseCmakeVersion("project(TelegramBotApi VERSION 10.4)\n"),
    { base: [10n, 4n, 0n], canonical: "10.4.0" },
  );
  for (const unsupported of [
    "project(TelegramBotApi VERSION 10.4.0.1 LANGUAGES CXX)",
    "project(TelegramBotApi VERSION 10.4.0-beta.1 LANGUAGES CXX)",
    "project(TelegramBotApi VERSION 10.04.0 LANGUAGES CXX)",
    "project(OtherProject VERSION 10.4.0)",
  ]) {
    assert.equal(parseCmakeVersion(unsupported), undefined);
  }

  assert.equal(compareBaseVersions([10n, 3n, 0n], [10n, 3n, 0n]), 0);
  assert.ok(compareBaseVersions([10n, 2n, 9n], [10n, 3n, 0n]) < 0);
  assert.ok(
    compareBaseVersions(
      [9007199254740991n, 0n, 0n],
      [9007199254740990n, 0n, 0n],
    ) > 0,
  );
});

const bumpFiles = [
  "upstream.json",
  "packages/launcher/package.json",
  ...TARGETS.map((target) => `packages/binaries/${target.id}/package.json`),
];

async function bumpFixture() {
  const root = await fs.mkdtemp(join(tmpdir(), "bot-api-bump-"));
  for (const file of bumpFiles) {
    const destination = join(root, file);
    await fs.mkdir(dirname(destination), { recursive: true });
    await fs.copyFile(file, destination);
  }
  const pin = await readUpstreamPin(join(root, "upstream.json"));
  const [major, minor] = versionParts(pin.version).base;
  // The watcher runs these tests after updating the checkout's upstream pin.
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

test("a mismatched binary package name or launcher optional pin leaves every bump file untouched", async () => {
  for (const [file, find, replace] of [
    [
      "packages/binaries/linux-x64/package.json",
      '"@deerdaily/bot-api-linux-x64"',
      '"@invalid/missing"',
    ],
    [
      "packages/launcher/package.json",
      '"@deerdaily/bot-api-linux-x64"',
      '"@invalid/missing"',
    ],
  ] as const) {
    const { root, version, tag } = await bumpFixture();
    try {
      const path = join(root, file);
      await fs.writeFile(
        path,
        (await fs.readFile(path, "utf8")).replace(find, replace),
        "utf8",
      );
      const before = await snapshot(root);
      await assert.rejects(() => bump("b".repeat(40), version, tag, root));
      assert.deepEqual(await snapshot(root), before);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("checkVersions rejects a mismatched optionalDependencies version pin or extra dependency", async () => {
  for (const mutate of [
    (launcher: { optionalDependencies: Record<string, string> }) => {
      launcher.optionalDependencies[TARGETS[0].packageName] = "0.0.0";
    },
    (launcher: { optionalDependencies: Record<string, string> }) => {
      launcher.optionalDependencies["@deerdaily/unexpected-extra"] = "1.0.0";
    },
  ]) {
    const { root } = await bumpFixture();
    try {
      const launcherPath = join(root, "packages/launcher/package.json");
      const launcher = await readLauncherManifest(launcherPath);
      assert.ok(launcher.optionalDependencies);
      mutate({ optionalDependencies: launcher.optionalDependencies });
      await fs.writeFile(launcherPath, JSON.stringify(launcher), "utf8");
      await assert.rejects(() => checkVersions(root));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("a bump updates launcher metadata and validates even the no-op path", async () => {
  const { root, version, tag } = await bumpFixture();
  try {
    const launcherPath = join(root, "packages/launcher/package.json");
    const beforeLauncher = await readLauncherManifest(launcherPath);
    await bump("b".repeat(40), version, tag, root);
    await checkVersions(root);
    const afterLauncher = await readLauncherManifest(launcherPath);
    for (const target of TARGETS) {
      assert.equal(
        afterLauncher.optionalDependencies?.[target.packageName],
        version,
      );
    }
    const [lMajor, lMinor, lPatch] = versionParts(beforeLauncher.version).base;
    assert.equal(afterLauncher.version, `${lMajor}.${lMinor}.${lPatch + 1n}`);
    const once = await snapshot(root);
    await bump("b".repeat(40), version, tag, root);
    assert.deepEqual(await snapshot(root), once);
    const targetPath = join(
      root,
      `packages/binaries/${TARGETS[0].id}/package.json`,
    );
    const targetManifest = await readBinaryManifest(targetPath);
    targetManifest.version = "9.0.0";
    await fs.writeFile(targetPath, JSON.stringify(targetManifest), "utf8");
    await assert.rejects(() => bump("b".repeat(40), version, tag, root));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a mid-bump write failure rolls back already updated files", async (t) => {
  const { root, version } = await bumpFixture();
  const before = await snapshot(root);
  const originalWrite = fs.writeFile;
  let writes = 0;
  let failed = false;
  let midBumpSnapshot: string[] | undefined;
  t.mock.method(
    fs,
    "writeFile",
    async (
      path: Parameters<typeof fs.writeFile>[0],
      data: Parameters<typeof fs.writeFile>[1],
      options?: Parameters<typeof fs.writeFile>[2],
    ) => {
      writes++;
      if (writes === 3 && !failed) {
        failed = true;
        midBumpSnapshot = await snapshot(root);
        throw new Error("simulated disk failure");
      }
      return await originalWrite(path, data, options);
    },
  );
  try {
    await assert.rejects(
      () => bump("b".repeat(40), version, null, root),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        assert.match(error.message, /Version bump failed/);
        assert.ok(error.errors[0] instanceof Error);
        assert.match(error.errors[0].message, /simulated disk failure/);
        return true;
      },
    );
    assert.ok(failed);
    assert.ok(
      midBumpSnapshot !== undefined,
      "Expected snapshot to be captured before simulated write failure",
    );
    const changedFiles = midBumpSnapshot.filter(
      (contents, index) => contents !== before[index],
    ).length;
    assert.ok(
      changedFiles >= 2,
      `Expected at least 2 files to be written before simulated failure, got ${changedFiles}`,
    );
    assert.deepEqual(await snapshot(root), before);
  } finally {
    t.mock.restoreAll();
    await fs.rm(root, { recursive: true, force: true });
  }
});
