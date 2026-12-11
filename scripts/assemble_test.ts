import assert from "node:assert/strict";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assemble, type PackedPackage } from "./assemble.ts";
import { command } from "./command.ts";
import { verifyTarball } from "./release.ts";
import { TARGETS } from "./targets.ts";

async function createAssembleFixture(): Promise<string> {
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

  const fakeBinary = new Uint8Array(100_000).fill(0x41);
  for (const target of TARGETS) {
    const pkgDir = join(root, `packages/binaries/${target.id}`);
    await mkdir(pkgDir, { recursive: true });
    await copyFile(
      `packages/binaries/${target.id}/package.json`,
      join(pkgDir, "package.json"),
    );
    const artifactDir = join(root, `artifacts/native-${target.id}`);
    await mkdir(artifactDir, { recursive: true });
    await writeFile(join(artifactDir, target.binaryName), fakeBinary);
  }
  return root;
}

test("assemble cleans stale release assets, emits LICENSES.tar.gz directly, and records tarball shasums", async () => {
  const root = await createAssembleFixture();
  try {
    await mkdir(join(root, "dist/release/LICENSES"), { recursive: true });
    await writeFile(join(root, "dist/release/stale.bin"), "stale");
    await writeFile(join(root, "dist/release/LICENSES/old.txt"), "old");

    await assemble({ includeLauncher: false, root });

    const releaseEntries = await readdir(join(root, "dist/release"), {
      withFileTypes: true,
    });
    assert.ok(
      releaseEntries.every((entry) => entry.isFile()),
      "dist/release must contain only files",
    );
    const releaseNames = releaseEntries.map((entry) => entry.name).sort();
    assert.deepEqual(
      releaseNames,
      [
        "LICENSES.tar.gz",
        "SHA256SUMS",
        ...TARGETS.map((target) => target.releaseAssetName),
      ].sort(),
    );

    const extracted = join(root, "extracted");
    await mkdir(extracted, { recursive: true });
    await command("tar", [
      "-xzf",
      join(root, "dist/release/LICENSES.tar.gz"),
      "-C",
      extracted,
    ]);
    assert.equal(
      await readFile(join(extracted, "LICENSES/MIT.txt"), "utf8"),
      "MIT license text\n",
    );
    assert.equal(
      await readFile(join(extracted, "LICENSES/NOTICE.txt"), "utf8"),
      "Third-party notices\n",
    );

    const packed = JSON.parse(
      await readFile(join(root, "dist/packages.json"), "utf8"),
    ) as PackedPackage[];
    assert.equal(packed.length, TARGETS.length);
    for (const pkg of packed) {
      assert.match(pkg.shasum, /^[a-f0-9]{40}$/);
      assert.match(pkg.integrity, /^sha512-/);
      const tarballBytes = await readFile(
        join(root, "dist/packages", pkg.filename),
      );
      verifyTarball(pkg, tarballBytes);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("assemble rejects non-file entries inside licenses/", async () => {
  const root = await createAssembleFixture();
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
