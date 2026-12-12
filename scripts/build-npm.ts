import { chmod, copyFile, rm, writeFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  checkVersions,
  expectedOptionalDependencies,
} from "./check-versions.ts";
import { command, isMain } from "./command.ts";

export async function buildLauncher(): Promise<void> {
  const { pin, launcher } = await checkVersions();

  await rm("dist/npm-launcher", { recursive: true, force: true });
  const tsc = fileURLToPath(
    new URL("../node_modules/typescript/bin/tsc", import.meta.url),
  );
  await command(process.execPath, [tsc, "-p", "tsconfig.build.json"]);
  await chmod("dist/npm-launcher/cli.js", 0o755);
  for (const file of ["README.md", "LICENSE"]) {
    await copyFile(`packages/launcher/${file}`, `dist/npm-launcher/${file}`);
  }
  const { private: _private, ...rest } = launcher;
  const publishManifest = {
    ...rest,
    optionalDependencies: expectedOptionalDependencies(pin.version),
  };
  await writeFile(
    "dist/npm-launcher/package.json",
    `${JSON.stringify(publishManifest, null, 2)}\n`,
  );
}

if (isMain(import.meta)) await buildLauncher();
