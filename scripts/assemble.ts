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
import { command, isMain } from "./command.ts";
import { createDeterministicTarGz, PACKAGES_DIR } from "./release.ts";
import { TARGETS } from "./targets.ts";

export interface PackedPackage {
  name: string;
  version: string;
  filename: string;
  integrity: string;
  shasum: string;
  manifest: Record<string, unknown>;
}

export async function assemble(
  options: { includeLauncher?: boolean; root?: string } = {},
): Promise<void> {
  const { includeLauncher = true, root = "." } = options;
  await checkVersions(root);
  const packagesDir = join(root, PACKAGES_DIR);
  const releaseDir = join(root, "dist/release");
  const licensesDir = join(root, "licenses");
  await rm(releaseDir, { recursive: true, force: true });
  await mkdir(packagesDir, { recursive: true });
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
  const licenses = Object.keys(licenseFiles).sort();
  for (const target of TARGETS) {
    const binary = target.binaryName;
    const source = join(root, `artifacts/native-${target.id}`, binary);
    const bytes = await readFile(source);
    if (bytes.length < 100_000) {
      throw new Error(`Not a native server binary: ${source}`);
    }
    const directory = join(root, `packages/binaries/${target.id}/bin`);
    const notices = join(root, `packages/binaries/${target.id}/LICENSES`);
    await mkdir(notices, { recursive: true });
    for (const license of licenses) {
      await writeFile(join(notices, license), licenseFiles[license]);
    }
    await mkdir(directory, { recursive: true });
    await copyFile(source, join(directory, binary));
    if (process.platform !== "win32") {
      await chmod(join(directory, binary), 0o755);
    }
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
  }
  const packed: PackedPackage[] = [];
  const directories = [
    ...TARGETS.map((target) => join(root, `packages/binaries/${target.id}`)),
    ...(includeLauncher ? [join(root, "dist/npm-launcher")] : []),
  ];
  for (const directory of directories) {
    const manifest = JSON.parse(
      await readFile(join(directory, "package.json"), "utf8"),
    );
    const output = await command(
      "npm",
      [
        "pack",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        resolve(packagesDir),
      ],
      { cwd: directory },
    );
    const info = JSON.parse(output)[manifest.name];
    assert.equal(
      typeof info?.filename,
      "string",
      `Missing filename from npm pack for ${manifest.name}`,
    );
    assert.equal(
      typeof info?.integrity,
      "string",
      `Missing integrity from npm pack for ${manifest.name}`,
    );
    assert.equal(
      typeof info?.shasum,
      "string",
      `Missing shasum from npm pack for ${manifest.name}`,
    );
    packed.push({
      name: manifest.name,
      version: manifest.version,
      filename: info.filename,
      integrity: info.integrity,
      shasum: info.shasum,
      manifest,
    });
  }
  await writeFile(
    join(root, "dist/packages.json"),
    `${JSON.stringify(packed, null, 2)}\n`,
  );
}
if (isMain(import.meta)) await assemble();
