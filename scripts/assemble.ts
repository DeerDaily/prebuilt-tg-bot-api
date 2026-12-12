import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";
import { buildLauncher } from "./build-npm.ts";
import { checkVersions } from "./check-versions.ts";
import { isMain } from "./command.ts";
import { type PackedPackage, writeBinaryManifest } from "./manifests.ts";
import {
  createDeterministicTarGz,
  PACKAGES_DIR,
  packPackage,
} from "./release.ts";
import { TARGETS } from "./targets.ts";

export async function assemble(
  options: { includeLauncher?: boolean; root?: string } = {},
): Promise<PackedPackage[]> {
  const { includeLauncher = true, root = "." } = options;
  const { pin } = await checkVersions(root);
  const packagesDir = join(root, PACKAGES_DIR);
  const binariesDir = join(root, "dist/binaries");
  const releaseDir = join(root, "dist/release");
  const licensesDir = join(root, "licenses");

  await rm(binariesDir, { recursive: true, force: true });
  await rm(releaseDir, { recursive: true, force: true });
  await mkdir(packagesDir, { recursive: true });
  await mkdir(binariesDir, { recursive: true });
  await mkdir(releaseDir, { recursive: true });

  const checksums: string[] = [];
  const licenseFiles: Record<string, Uint8Array> = {};
  for (const entry of await readdir(licensesDir, { withFileTypes: true })) {
    assert.ok(
      entry.isFile(),
      `Unexpected directory in licenses: ${entry.name}`,
    );
    licenseFiles[entry.name] = await readFile(join(licensesDir, entry.name));
  }
  const licenseEntries = Object.entries(licenseFiles).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const packed: PackedPackage[] = [];
  for (const target of TARGETS) {
    const binary = target.binaryName;
    const source = join(root, `artifacts/native-${target.id}`, binary);
    const bytes = await readFile(source);
    if (bytes.length < 100_000) {
      throw new Error(`Not a native server binary: ${source}`);
    }
    const pkgDir = join(binariesDir, target.id);
    const binDir = join(pkgDir, "bin");
    const noticesDir = join(pkgDir, "LICENSES");
    await writeBinaryManifest(pkgDir, target, pin.version);
    await mkdir(noticesDir, { recursive: true });
    for (const [license, licenseBytes] of licenseEntries) {
      await writeFile(join(noticesDir, license), licenseBytes);
    }
    await mkdir(binDir, { recursive: true });
    await copyFile(source, join(binDir, binary));
    if (process.platform !== "win32") {
      await chmod(join(binDir, binary), 0o755);
    }
    packed.push(await packPackage(pkgDir, packagesDir));

    const asset = target.releaseAssetName;
    await copyFile(source, join(releaseDir, asset));
    checksums.push(
      `${createHash("sha256").update(bytes).digest("hex")}  ${asset}`,
    );
  }
  await writeFile(join(releaseDir, "SHA256SUMS"), `${checksums.join("\n")}\n`);
  await writeFile(
    join(releaseDir, "LICENSES.tar.gz"),
    createDeterministicTarGz("LICENSES", licenseFiles),
  );

  if (includeLauncher) {
    assert.equal(
      resolve(root),
      resolve("."),
      "assemble() with includeLauncher requires the repository root",
    );
    await buildLauncher();
    packed.push(
      await packPackage(join(root, "dist/npm-launcher"), packagesDir),
    );
  }
  await writeFile(
    join(root, "dist/packages.json"),
    `${JSON.stringify(packed, null, 2)}\n`,
  );
  return packed;
}

if (isMain(import.meta)) await assemble();
