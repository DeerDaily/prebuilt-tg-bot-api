import { chmod, copyFile, rm, writeFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { checkVersions } from "./check-versions.ts";
import { command, isMain } from "./command.ts";
import { readLauncherManifest } from "./manifests.ts";

export async function buildLauncher(): Promise<void> {
  await checkVersions();
  const manifest = await readLauncherManifest("packages/launcher/package.json");

  await rm("dist/npm-launcher", { recursive: true, force: true });
  const tsc = fileURLToPath(
    new URL("../node_modules/typescript/bin/tsc", import.meta.url),
  );
  await command(process.execPath, [tsc, "-p", "tsconfig.build.json"]);
  await chmod("dist/npm-launcher/cli.js", 0o755);
  for (const file of ["README.md", "LICENSE"]) {
    await copyFile(`packages/launcher/${file}`, `dist/npm-launcher/${file}`);
  }
  const { private: _private, ...publishManifest } = manifest;
  await writeFile(
    "dist/npm-launcher/package.json",
    `${JSON.stringify(publishManifest, null, 2)}\n`,
  );
}

if (isMain(import.meta)) await buildLauncher();
