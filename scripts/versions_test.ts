import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { bump, validatePin } from "./bump-upstream.ts";
import {
  checkVersions,
  checkWorkflowMatrices,
  extractWorkflowMatrixTargets,
  MATRIX_WORKFLOWS,
} from "./check-versions.ts";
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

test("extractWorkflowMatrixTargets handles varied item order, quotes, and comments", () => {
  const yaml = [
    "name: Example",
    "jobs:",
    "  build:",
    "    strategy:",
    "      # target: ignored-comment",
    "      matrix:",
    "        include:",
    `          - target: "linux-x64" # consumed by ${"$"}{{ matrix.target }}`,
    "          - runner: ubuntu-24.04-arm",
    "            target: 'linux-arm64' # single quoted",
    "          -",
    "            runner: blacksmith-6vcpu-macos-15",
    "            target: darwin-arm64",
    `          - target: win32-x64 # ${"$"}{{ matrix.runner }}`,
    "            runner: windows-latest",
    `    runs-on: ${"$"}{{ matrix.runner }}`,
    "",
  ].join("\n");
  assert.deepEqual(extractWorkflowMatrixTargets(yaml, "example.yml"), [
    "linux-x64",
    "linux-arm64",
    "darwin-arm64",
    "win32-x64",
  ]);
});

test("extractWorkflowMatrixTargets fails closed on unsupported or malformed matrix syntax", () => {
  const cases: Array<[string, string, RegExp]> = [
    [
      "missing matrix block",
      "jobs:\n  build:\n    runs-on: ubuntu-24.04\n",
      /Expected exactly one matrix: block/,
    ],
    [
      "multiple matrix blocks",
      [
        "jobs:",
        "  a:",
        "    strategy:",
        "      matrix:",
        "        include:",
        "          - target: linux-x64",
        "  b:",
        "    strategy:",
        "      matrix:",
        "        include:",
        "          - target: linux-arm64",
      ].join("\n"),
      /Expected exactly one matrix: block/,
    ],
    [
      "flow style include",
      "jobs:\n  build:\n    strategy:\n      matrix:\n        include: [{ target: linux-x64 }]\n",
      /flow style/i,
    ],
    [
      "YAML anchor/alias",
      [
        "jobs:",
        "  build:",
        "    strategy:",
        "      matrix:",
        "        include:",
        "          - &item",
        "            target: linux-x64",
      ].join("\n"),
      /anchors and aliases/i,
    ],
    [
      "dynamic expression in include",
      [
        "jobs:",
        "  build:",
        "    strategy:",
        "      matrix:",
        "        include:",
        `          - target: ${"$"}{{ inputs.target }}`,
      ].join("\n"),
      /expression/i,
    ],
    [
      "target used as matrix axis",
      [
        "jobs:",
        "  build:",
        "    strategy:",
        "      matrix:",
        "        target:",
        "          - linux-x64",
      ].join("\n"),
      /only matrix\.include is supported/,
    ],
    [
      "include item missing target",
      [
        "jobs:",
        "  build:",
        "    strategy:",
        "      matrix:",
        "        include:",
        "          - runner: ubuntu-24.04",
      ].join("\n"),
      /missing target/,
    ],
    [
      "duplicate target key inside one item",
      [
        "jobs:",
        "  build:",
        "    strategy:",
        "      matrix:",
        "        include:",
        "          - target: linux-x64",
        "            target: linux-arm64",
      ].join("\n"),
      /Duplicate target key/,
    ],
    [
      "nested mapping with target key",
      [
        "jobs:",
        "  build:",
        "    strategy:",
        "      matrix:",
        "        include:",
        "          - metadata:",
        "              target: linux-x64",
        "            runner: ubuntu-24.04",
      ].join("\n"),
      /Nested mappings or empty values/,
    ],
    [
      "multiline plain scalar continuation",
      [
        "jobs:",
        "  build:",
        "    strategy:",
        "      matrix:",
        "        include:",
        "          - target: linux-x64",
        "              (glibc and musl)",
        "            runner: ubuntu-24.04",
      ].join("\n"),
      /Unexpected indentation/,
    ],
    [
      "same-indent continuation line without key",
      [
        "jobs:",
        "  build:",
        "    strategy:",
        "      matrix:",
        "        include:",
        "          - target: linux-x64",
        "            (glibc and musl)",
      ].join("\n"),
      /Expected flat key: value/,
    ],
    [
      "block scalar value on sibling key",
      [
        "jobs:",
        "  build:",
        "    strategy:",
        "      matrix:",
        "        include:",
        "          - target: linux-x64",
        "            runner: |",
        "              ubuntu-24.04",
      ].join("\n"),
      /Block scalars are not supported/,
    ],
  ];

  for (const [label, yaml, pattern] of cases) {
    assert.throws(
      () => extractWorkflowMatrixTargets(yaml, `${label}.yml`),
      pattern,
      label,
    );
  }
});

test("checkWorkflowMatrices rejects missing, extra, or duplicate workflow targets", async () => {
  const validTargets = TARGETS.map((target) => target.id);
  const renderWorkflow = (targets: readonly string[]) =>
    [
      "jobs:",
      "  test:",
      "    strategy:",
      "      matrix:",
      "        include:",
      ...targets.map((target) => `          - target: ${target}`),
      "",
    ].join("\n");

  const cases: Array<[string, string[], RegExp]> = [
    ["missing target", validTargets.slice(1), /must match TARGETS/],
    ["extra target", [...validTargets, "freebsd-x64"], /must match TARGETS/],
    [
      "duplicate target",
      [...validTargets, TARGETS[0].id],
      /Duplicate target entries/,
    ],
  ];

  for (const mutatedWorkflow of MATRIX_WORKFLOWS) {
    for (const [label, mutated, pattern] of cases) {
      const root = await fs.mkdtemp(join(tmpdir(), "bot-api-matrix-"));
      try {
        for (const workflow of MATRIX_WORKFLOWS) {
          const dest = join(root, workflow);
          await fs.mkdir(dirname(dest), { recursive: true });
          await fs.writeFile(
            dest,
            renderWorkflow(
              workflow === mutatedWorkflow ? mutated : validTargets,
            ),
            "utf8",
          );
        }
        await assert.rejects(
          () => checkWorkflowMatrices(root),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, pattern);
            assert.ok(
              error.message.includes(mutatedWorkflow),
              `Expected error message to name ${mutatedWorkflow}, got: ${error.message}`,
            );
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
    assert.notEqual(afterLauncher.version, beforeLauncher.version);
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
