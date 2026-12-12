import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  npmJsonEntry,
  parseBinaryManifest,
  parseLauncherManifest,
  parseNpmPackOutput,
  parsePackedPackages,
  parseUpstreamPin,
  readBinaryManifest,
  readLauncherManifest,
  readPackedPackages,
  readUpstreamPin,
} from "./manifests.ts";
import { TARGETS } from "./targets.ts";

test("parseUpstreamPin accepts valid pins and rejects malformed shapes", () => {
  const valid = parseUpstreamPin(
    JSON.stringify({
      repository: "tdlib/telegram-bot-api",
      ref: "a".repeat(40),
      tag: null,
      version: "10.3.0",
    }),
    "fixture/upstream.json",
  );
  assert.equal(valid.repository, "tdlib/telegram-bot-api");
  assert.equal(valid.tag, null);

  const tagged = parseUpstreamPin(
    JSON.stringify({
      repository: "tdlib/telegram-bot-api",
      ref: "a".repeat(40),
      tag: "v10.3",
      version: "10.3.0",
    }),
  );
  assert.equal(tagged.tag, "v10.3");

  assert.throws(
    () => parseUpstreamPin("{", "bad.json"),
    /Invalid JSON in bad\.json/,
  );
  for (const invalid of [
    "null",
    "[]",
    JSON.stringify({ ref: "a", tag: null, version: "1.0.0" }),
    JSON.stringify({ repository: "", ref: "a", tag: null, version: "1.0.0" }),
    JSON.stringify({ repository: "r", ref: 123, tag: null, version: "1.0.0" }),
    JSON.stringify({ repository: "r", ref: "a", tag: 123, version: "1.0.0" }),
    JSON.stringify({ repository: "r", ref: "a", tag: null }),
  ]) {
    assert.throws(() => parseUpstreamPin(invalid, "bad.json"), /bad\.json/);
  }
});

test("parseLauncherManifest preserves extra fields and rejects malformed shapes", () => {
  const manifest = parseLauncherManifest(
    JSON.stringify({
      name: "@deerdaily/bot-api",
      version: "0.1.0",
      private: true,
      license: "MIT",
      optionalDependencies: { "@deerdaily/bot-api-linux-x64": "10.3.0" },
    }),
    "fixture/package.json",
  );
  assert.equal(manifest.name, "@deerdaily/bot-api");
  assert.equal((manifest as Record<string, unknown>).license, "MIT");

  // Missing optionalDependencies is allowed by the shape parser so domain
  // checks can report specific errors.
  const minimal = parseLauncherManifest(
    JSON.stringify({ name: "@deerdaily/bot-api", version: "0.1.0" }),
  );
  assert.equal(minimal.optionalDependencies, undefined);

  for (const invalid of [
    "[]",
    JSON.stringify({ version: "0.1.0" }),
    JSON.stringify({ name: "@deerdaily/bot-api", version: "" }),
    JSON.stringify({
      name: "@deerdaily/bot-api",
      version: "0.1.0",
      optionalDependencies: ["bad"],
    }),
    JSON.stringify({
      name: "@deerdaily/bot-api",
      version: "0.1.0",
      optionalDependencies: { a: 123 },
    }),
  ]) {
    assert.throws(
      () => parseLauncherManifest(invalid, "bad-launcher.json"),
      /bad-launcher\.json/,
    );
  }
});

test("parseBinaryManifest preserves extra fields and rejects malformed shapes", () => {
  const manifest = parseBinaryManifest(
    JSON.stringify({
      name: "@deerdaily/bot-api-linux-x64",
      version: "10.3.0",
      os: ["linux"],
      cpu: ["x64"],
      files: ["bin", "LICENSES"],
    }),
    "fixture/bin.json",
  );
  assert.deepEqual(manifest.os, ["linux"]);
  assert.deepEqual(manifest.cpu, ["x64"]);
  assert.deepEqual((manifest as Record<string, unknown>).files, [
    "bin",
    "LICENSES",
  ]);

  for (const invalid of [
    "null",
    JSON.stringify({
      name: "pkg",
      version: "1.0.0",
      os: "linux",
      cpu: ["x64"],
    }),
    JSON.stringify({ name: "pkg", version: "1.0.0", os: ["linux"], cpu: [1] }),
    JSON.stringify({ name: "pkg", version: "1.0.0", cpu: ["x64"] }),
  ]) {
    assert.throws(
      () => parseBinaryManifest(invalid, "bad-bin.json"),
      /bad-bin\.json/,
    );
  }
});

test("parsePackedPackages validates array entries and nested manifest objects", () => {
  const valid = parsePackedPackages(
    JSON.stringify([
      {
        name: "@deerdaily/bot-api-linux-x64",
        version: "10.3.0",
        filename: "deerdaily-bot-api-linux-x64-10.3.0.tgz",
        integrity: "sha512-abc",
        shasum: "0".repeat(40),
        manifest: { name: "@deerdaily/bot-api-linux-x64" },
      },
    ]),
    "fixture/packages.json",
  );
  assert.equal(valid.length, 1);

  for (const invalid of [
    "{}",
    JSON.stringify([null]),
    JSON.stringify([
      {
        name: "pkg",
        version: "1.0.0",
        filename: "pkg.tgz",
        integrity: "sha512-x",
        shasum: "abc",
        manifest: [],
      },
    ]),
    JSON.stringify([
      {
        name: "pkg",
        version: "1.0.0",
        filename: "",
        integrity: "sha512-x",
        shasum: "abc",
        manifest: {},
      },
    ]),
  ]) {
    assert.throws(
      () => parsePackedPackages(invalid, "bad-packages.json"),
      /bad-packages\.json/,
    );
  }
});

test("npmJsonEntry and parseNpmPackOutput unwrap both keyed and flat npm JSON", () => {
  const payload = {
    filename: "pkg-1.0.0.tgz",
    integrity: "sha512-xyz",
    shasum: "a".repeat(40),
  };
  assert.deepEqual(
    parseNpmPackOutput(JSON.stringify({ "@scope/pkg": payload }), "@scope/pkg"),
    payload,
  );
  assert.deepEqual(
    parseNpmPackOutput(JSON.stringify(payload), "@scope/pkg"),
    payload,
  );
  assert.deepEqual(npmJsonEntry({ "@scope/pkg": { ok: true } }, "@scope/pkg"), {
    ok: true,
  });
  assert.throws(() => npmJsonEntry(null, "@scope/pkg"), /@scope\/pkg/);
  assert.throws(() => npmJsonEntry({ "@scope/pkg": [] }, "@scope/pkg"));
  assert.throws(
    () =>
      parseNpmPackOutput(
        JSON.stringify({ "@scope/pkg": { filename: "a.tgz" } }),
        "@scope/pkg",
      ),
    /integrity/,
  );
});

test("read* manifest helpers load real repository manifests and temporary packed lists", async () => {
  const pin = await readUpstreamPin();
  assert.ok(pin.repository.length > 0);
  const launcher = await readLauncherManifest();
  assert.ok(launcher.optionalDependencies);
  for (const target of TARGETS) {
    const binary = await readBinaryManifest(
      `packages/binaries/${target.id}/package.json`,
    );
    assert.equal(binary.name, target.packageName);
  }

  const dir = await mkdtemp(join(tmpdir(), "bot-api-manifests-test-"));
  try {
    const file = join(dir, "packages.json");
    await writeFile(
      file,
      JSON.stringify([
        {
          name: launcher.name,
          version: launcher.version,
          filename: "launcher.tgz",
          integrity: "sha512-test",
          shasum: "b".repeat(40),
          manifest: launcher,
        },
      ]),
    );
    const loaded = await readPackedPackages(file);
    assert.equal(loaded[0]?.name, launcher.name);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
