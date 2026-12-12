import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { assemble } from "./assemble.ts";
import { command } from "./command.ts";
import { readPackedPackages, readUpstreamPin } from "./manifests.ts";
import { verifyTarball } from "./release.ts";
import { TARGETS } from "./targets.ts";

async function createAssembleFixture(): Promise<{
  root: string;
  binaries: Map<string, Buffer>;
}> {
  const root = await mkdtemp(join(tmpdir(), "bot-api-assemble-test-"));
  await copyFile("upstream.json", join(root, "upstream.json"));
  await mkdir(join(root, "packages/launcher"), { recursive: true });
  await copyFile(
    "packages/launcher/package.json",
    join(root, "packages/launcher/package.json"),
  );
  await mkdir(join(root, "licenses"), { recursive: true });
  await writeFile(join(root, "licenses/MIT.txt"), "MIT license text\n");
  await writeFile(join(root, "licenses/NOTICE.txt"), "Third-party notices\n");

  const binaries = new Map<string, Buffer>();
  TARGETS.forEach((target, index) => {
    binaries.set(target.id, Buffer.alloc(100_000, 0x41 + index));
  });
  for (const target of TARGETS) {
    const artifactDir = join(root, `artifacts/native-${target.id}`);
    await mkdir(artifactDir, { recursive: true });
    const bytes = binaries.get(target.id);
    assert.ok(bytes);
    await writeFile(join(artifactDir, target.binaryName), bytes);
  }
  return { root, binaries };
}

test("assemble cleans stale outputs, packs complete verified tarballs, and emits matching SHA256SUMS and LICENSES.tar.gz", async () => {
  const { root, binaries } = await createAssembleFixture();
  try {
    const pin = await readUpstreamPin(join(root, "upstream.json"));
    // Seed stale files in both release and binary staging directories.
    await mkdir(join(root, "dist/release/LICENSES"), { recursive: true });
    await writeFile(join(root, "dist/release/stale.bin"), "stale");
    await mkdir(join(root, "dist/binaries/linux-x64/LICENSES"), {
      recursive: true,
    });
    await writeFile(
      join(root, "dist/binaries/linux-x64/LICENSES/stale.txt"),
      "stale",
    );

    const returned = await assemble({ includeLauncher: false, root });
    const persisted = await readPackedPackages(
      join(root, "dist/packages.json"),
    );
    assert.deepEqual(persisted, returned);
    assert.equal(returned.length, TARGETS.length);

    // Verify dist/release contains only expected files and accurate SHA256SUMS.
    const releaseEntries = await readdir(join(root, "dist/release"), {
      withFileTypes: true,
    });
    assert.ok(releaseEntries.every((entry) => entry.isFile()));
    assert.deepEqual(
      releaseEntries.map((entry) => entry.name).sort(),
      [
        "LICENSES.tar.gz",
        "SHA256SUMS",
        ...TARGETS.map((target) => target.releaseAssetName),
      ].sort(),
    );
    const expectedChecksums = new Map<string, string>();
    for (const target of TARGETS) {
      const emittedAsset = await readFile(
        join(root, "dist/release", target.releaseAssetName),
      );
      assert.deepEqual(emittedAsset, binaries.get(target.id));
      expectedChecksums.set(
        target.releaseAssetName,
        createHash("sha256").update(emittedAsset).digest("hex"),
      );
    }
    const actualChecksums = new Map(
      (await readFile(join(root, "dist/release/SHA256SUMS"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => {
          const [digest, filename] = line.split("  ");
          assert.ok(digest && filename, `Malformed SHA256SUMS line: ${line}`);
          return [filename, digest] as const;
        }),
    );
    assert.deepEqual(actualChecksums, expectedChecksums);

    // Extract LICENSES.tar.gz and verify exact license files.
    const extractedLicenses = join(root, "extracted-licenses");
    await mkdir(extractedLicenses, { recursive: true });
    await command("tar", [
      "-xzf",
      join(root, "dist/release/LICENSES.tar.gz"),
      "-C",
      extractedLicenses,
    ]);
    assert.equal(
      await readFile(join(extractedLicenses, "LICENSES/MIT.txt"), "utf8"),
      "MIT license text\n",
    );
    assert.equal(
      await readFile(join(extractedLicenses, "LICENSES/NOTICE.txt"), "utf8"),
      "Third-party notices\n",
    );

    // Independently inspect each packed npm tarball's manifest, binary, and notices.
    for (const target of TARGETS) {
      const pkg = returned.find((entry) => entry.name === target.packageName);
      assert.ok(pkg, `Missing packed tarball for ${target.packageName}`);
      assert.match(pkg.shasum, /^[a-f0-9]{40}$/);
      assert.match(pkg.integrity, /^sha512-/);
      const tarballPath = join(root, "dist/packages", pkg.filename);
      verifyTarball(pkg, await readFile(tarballPath));

      const unpacked = join(root, `unpacked-${target.id}`);
      await mkdir(unpacked, { recursive: true });
      await command("tar", ["-xzf", tarballPath, "-C", unpacked]);
      const pkgRoot = join(unpacked, "package");
      const manifest = JSON.parse(
        await readFile(join(pkgRoot, "package.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(manifest.name, target.packageName);
      assert.equal(manifest.version, pin.version);
      assert.deepEqual(manifest.os, [target.os]);
      assert.deepEqual(manifest.cpu, [target.cpu]);
      assert.equal(manifest.libc, undefined);
      assert.equal(manifest.scripts, undefined);
      assert.deepEqual(manifest.files, ["bin", "LICENSES"]);
      assert.deepEqual(manifest.repository, {
        type: "git",
        url: "git+https://github.com/DeerDaily/prebuilt-tg-bot-api.git",
      });
      assert.equal(
        manifest.license,
        target.os === "linux"
          ? "BSL-1.0 AND Apache-2.0 AND Zlib AND MIT AND GPL-3.0-or-later WITH GCC-exception-3.1"
          : "MIT AND BSL-1.0 AND Apache-2.0 AND Zlib",
      );

      const shippedBin = join(pkgRoot, "bin", target.binaryName);
      assert.deepEqual(await readFile(shippedBin), binaries.get(target.id));
      if (process.platform !== "win32") {
        assert.ok(((await stat(shippedBin)).mode & 0o111) !== 0);
      }
      const shippedNotices = (await readdir(join(pkgRoot, "LICENSES"))).sort();
      assert.deepEqual(shippedNotices, ["MIT.txt", "NOTICE.txt"]);
      assert.equal(
        await readFile(join(pkgRoot, "LICENSES/MIT.txt"), "utf8"),
        "MIT license text\n",
      );
      assert.equal(
        await readFile(join(pkgRoot, "LICENSES/NOTICE.txt"), "utf8"),
        "Third-party notices\n",
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("assemble rejects non-file entries inside licenses/", async () => {
  const { root } = await createAssembleFixture();
  try {
    await mkdir(join(root, "licenses/nested"), { recursive: true });
    await assert.rejects(
      () => assemble({ includeLauncher: false, root }),
      /Unexpected directory in licenses: nested/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
