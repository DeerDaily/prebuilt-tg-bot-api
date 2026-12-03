import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { bump, validatePin } from "./bump-upstream.ts";
import { checkVersions } from "./check-versions.ts";
import { targets } from "./targets.ts";
import { validateVersionAdvance, versionParts } from "./versions.ts";

test(
  "release metadata and launcher dependency pin stay in sync",
  () => checkVersions(),
);

test("upstream pins reject moving references and platform versions", () => {
  const sha = "a".repeat(40);
  validatePin(sha, "10.3.0", null);
  validatePin(sha, "10.3.0-build.2", "v10.3");
  assert.throws(() => validatePin("master", "10.3.0", null));
  assert.throws(() => validatePin(sha, "10.3.0-linux-x64", null));
  assert.throws(() => validatePin(sha, "latest", null));
});

test("version validation rejects malformed numbers and mismatched tags", () => {
  const sha = "a".repeat(40);
  for (const version of ["01.2.3", "1.02.3", "1.2.03", "10.3.0-build.01"]) {
    assert.throws(() => validatePin(sha, version, null));
  }
  assert.throws(() => validatePin(sha, "10.3.0", "v10.4"), /does not match/);
  validatePin(sha, "10.3.0-build.2", "v10.3");
});

test("version advancement rejects rollback while preserving release rebuilds", () => {
  for (
    const [old, next] of [["10.3.0", "10.2.9"], [
      "10.3.0-build.2",
      "10.3.0-build.1",
    ], ["10.3.0-build.2", "10.3.0-build.2"]]
  ) assert.throws(() => validateVersionAdvance(old, next));
  for (
    const [old, next] of [
      ["10.3.0", "10.3.0-build.1"],
      ["10.3.0-build.2", "10.3.0-build.10"],
      ["10.3.0-build.2", "10.3.0"],
      ["10.3.0-build.2", "10.4.0"],
    ]
  ) validateVersionAdvance(old, next);
});

const bumpFiles = [
  "upstream.json",
  "packages/launcher/src/binary.ts",
  "packages/launcher/package.json",
  ...targets.map((target) => `packages/binaries/${target}/package.json`),
];

async function bumpFixture() {
  const root = await fs.mkdtemp(join(tmpdir(), "bot-api-bump-"));
  for (const file of bumpFiles) {
    const destination = join(root, file);
    await fs.mkdir(dirname(destination), { recursive: true });
    await fs.copyFile(file, destination);
  }
  const pin = JSON.parse(await fs.readFile(join(root, "upstream.json"), "utf8"));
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

test("a missing binary resolver prefix or launcher optional pin leaves every bump file untouched", async () => {
  for (
    const [file, find, replace] of [
      [
        "packages/launcher/src/binary.ts",
        "@deerdaily/bot-api-",
        "@invalid/missing-",
      ],
      [
        "packages/launcher/package.json",
        '"@deerdaily/bot-api-linux-x64"',
        '"@invalid/missing"',
      ],
    ] as const
  ) {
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

test("a bump updates launcher metadata and validates even the no-op path", async () => {
  const { root, version, tag } = await bumpFixture();
  try {
    const launcherPath = join(root, "packages/launcher/package.json");
    const beforeLauncher = JSON.parse(await fs.readFile(launcherPath, "utf8"));
    await bump("b".repeat(40), version, tag, root);
    await checkVersions(root);
    const afterLauncher = JSON.parse(await fs.readFile(launcherPath, "utf8"));
    for (const target of targets) {
      assert.equal(
        afterLauncher.optionalDependencies[`@deerdaily/bot-api-${target}`],
        version,
      );
    }
    assert.notEqual(afterLauncher.version, beforeLauncher.version);
    const once = await snapshot(root);
    await bump("b".repeat(40), version, tag, root);
    assert.deepEqual(await snapshot(root), once);
    const targetPath = join(root, `packages/binaries/${targets[0]}/package.json`);
    const targetManifest = JSON.parse(await fs.readFile(targetPath, "utf8"));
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
  let failed = false;
  t.mock.method(
    fs,
    "writeFile",
    async (
      path: Parameters<typeof fs.writeFile>[0],
      data: Parameters<typeof fs.writeFile>[1],
      options?: Parameters<typeof fs.writeFile>[2],
    ) => {
      if (
        String(path) === join(root, "packages/launcher/package.json") && !failed
      ) {
        failed = true;
        throw new Error("simulated disk failure");
      }
      return await originalWrite(path, data, options);
    },
  );
  try {
    await assert.rejects(
      () => bump("b".repeat(40), version, null, root),
      /Version bump failed/,
    );
    assert.ok(failed);
    assert.deepEqual(await snapshot(root), before);
  } finally {
    t.mock.restoreAll();
    await fs.rm(root, { recursive: true, force: true });
  }
});
