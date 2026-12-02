import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";
import { checkVersions } from "./check-versions.ts";
import { command, isMain } from "./command.ts";
import { binaryName, targets } from "./targets.ts";

export interface PackedPackage {
  name: string;
  version: string;
  filename: string;
  integrity: string;
  manifest: Record<string, unknown>;
}

export async function assemble(
  options: { includeLauncher?: boolean } = {},
): Promise<void> {
  const { includeLauncher = true } = options;
  await checkVersions();
  await mkdir("dist/packages", { recursive: true });
  await mkdir("dist/release", { recursive: true });
  const checksums: string[] = [];
  const licenses: string[] = [];
  for (const entry of await readdir("licenses", { withFileTypes: true })) {
    if (entry.isFile()) licenses.push(entry.name);
  }
  for (const target of targets) {
    const binary = binaryName(target);
    const source = `artifacts/native-${target}/${binary}`;
    const bytes = await readFile(source);
    if (bytes.length < 100_000) {
      throw new Error(`Not a native server binary: ${source}`);
    }
    const directory = `packages/binaries/${target}/bin`;
    const notices = `packages/binaries/${target}/LICENSES`;
    await mkdir(notices, { recursive: true });
    for (const license of licenses) {
      await copyFile(`licenses/${license}`, `${notices}/${license}`);
    }
    await mkdir(directory, { recursive: true });
    await copyFile(source, `${directory}/${binary}`);
    if (process.platform !== "win32") {
      await chmod(`${directory}/${binary}`, 0o755);
    }
    const asset = `telegram-bot-api-${target}${
      target === "win32-x64" ? ".exe" : ""
    }`;
    await copyFile(source, `dist/release/${asset}`);
    checksums.push(
      `${createHash("sha256").update(bytes).digest("hex")}  ${asset}`,
    );
  }
  await writeFile("dist/release/SHA256SUMS", checksums.join("\n") + "\n");
  await mkdir("dist/release/LICENSES", { recursive: true });
  for (const license of licenses) {
    await copyFile(
      `licenses/${license}`,
      `dist/release/LICENSES/${license}`,
    );
  }
  if (includeLauncher) {
    await command(process.execPath, ["scripts/build-npm.mjs"]);
  }
  const packed: PackedPackage[] = [];
  const directories = [
    ...targets.map((target) => `packages/binaries/${target}`),
    "packages/binaries/meta",
    ...(includeLauncher ? ["dist/npm-launcher"] : []),
  ];
  for (const directory of directories) {
    const manifest = JSON.parse(
      await readFile(join(directory, "package.json"), "utf8"),
    );
    const output = await command("npm", [
      "pack",
      "--ignore-scripts",
      "--json",
      "--pack-destination",
      resolve("dist/packages"),
    ], { cwd: directory });
    const [info] = JSON.parse(output);
    packed.push({
      name: manifest.name,
      version: manifest.version,
      filename: info.filename,
      integrity: info.integrity,
      manifest,
    });
  }
  await writeFile("dist/packages.json", JSON.stringify(packed, null, 2) + "\n");
}
if (isMain(import.meta.url)) await assemble();
