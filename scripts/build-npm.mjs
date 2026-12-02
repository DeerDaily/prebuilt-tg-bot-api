import assert from "node:assert/strict";
import { stripTypeScriptTypes } from "node:module";
import { chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const manifest = JSON.parse(
  await readFile("packages/launcher/package.json", "utf8"),
);
const pin = JSON.parse(await readFile("upstream.json", "utf8"));
assert.equal(
  manifest.dependencies?.["@deerdaily/bot-api-binaries"],
  pin.version,
  "packages/launcher/package.json binary dependency must match upstream.json",
);

for (
  const file of [
    "cli.ts",
    "mod.ts",
    "src/api.ts",
    "src/process.ts",
    "src/binary.ts",
  ]
) {
  const source = (await readFile(`packages/launcher/${file}`, "utf8"))
    .replace(/(["'])(\.\.?\/[^"']+)\.ts\1/g, "$1$2.js$1");
  const path = `dist/npm-launcher/${file.replace(/\.ts$/, ".js")}`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stripTypeScriptTypes(source));
}
await chmod("dist/npm-launcher/cli.js", 0o755);
for (const file of ["README.md", "LICENSE"]) {
  await copyFile(`packages/launcher/${file}`, `dist/npm-launcher/${file}`);
}
await copyFile("packages/launcher/api.d.ts", "dist/npm-launcher/mod.d.ts");
const { private: _private, ...publishManifest } = manifest;
await writeFile(
  "dist/npm-launcher/package.json",
  JSON.stringify(publishManifest, null, 2) + "\n",
);
