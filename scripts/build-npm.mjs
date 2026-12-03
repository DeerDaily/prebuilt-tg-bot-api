import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, copyFile, readFile, rm, writeFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { targets } from "./targets.ts";

const manifest = JSON.parse(
  await readFile("packages/launcher/package.json", "utf8"),
);
const pin = JSON.parse(await readFile("upstream.json", "utf8"));
const optionalDependencies = manifest.optionalDependencies ?? {};
assert.equal(
  Object.keys(optionalDependencies).length,
  targets.length,
  "packages/launcher/package.json optionalDependencies must list only the supported platform packages",
);
for (const target of targets) {
  const name = `@deerdaily/bot-api-${target}`;
  assert.equal(
    optionalDependencies[name],
    pin.version,
    `packages/launcher/package.json must pin ${name}@${pin.version}`,
  );
}

await rm("dist/npm-launcher", { recursive: true, force: true });
const tsc = fileURLToPath(
  new URL("../node_modules/typescript/bin/tsc", import.meta.url),
);
execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], {
  stdio: "inherit",
});
await chmod("dist/npm-launcher/cli.js", 0o755);
for (const file of ["README.md", "LICENSE"]) {
  await copyFile(`packages/launcher/${file}`, `dist/npm-launcher/${file}`);
}
const { private: _private, ...publishManifest } = manifest;
await writeFile(
  "dist/npm-launcher/package.json",
  JSON.stringify(publishManifest, null, 2) + "\n",
);
