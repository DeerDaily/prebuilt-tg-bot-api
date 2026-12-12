import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { bump, validatePin } from "./bump-upstream.ts";
import { checkVersions } from "./check-versions.ts";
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
        String(path) === join(root, "packages/launcher/package.json") &&
        !failed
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
