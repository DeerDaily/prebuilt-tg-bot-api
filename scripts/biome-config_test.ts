import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runCommand } from "./command.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIOME_CONFIG = join(REPO_ROOT, "biome.json");
const BIOME_BIN = createRequire(import.meta.url).resolve(
  "@biomejs/biome/bin/biome",
);

interface BiomeDiagnostic {
  category?: string;
  severity?: string;
  message?: string;
  location?: {
    path?: string;
  };
}

interface BiomeJsonReport {
  diagnostics?: BiomeDiagnostic[];
}

async function lintFixtures(
  fixtures: Record<string, string>,
): Promise<{ code: number; diagnostics: BiomeDiagnostic[] }> {
  const dir = await mkdtemp(join(tmpdir(), "bot-api-biome-config-"));
  try {
    const paths: string[] = [];
    for (const [name, source] of Object.entries(fixtures)) {
      const filePath = join(dir, name);
      await writeFile(filePath, source, "utf8");
      paths.push(filePath);
    }
    const result = await runCommand(process.execPath, [
      BIOME_BIN,
      "lint",
      `--config-path=${BIOME_CONFIG}`,
      "--reporter=json",
      ...paths,
    ]);
    assert.ok(
      result.stdout.trim().length > 0,
      `Expected JSON output from biome lint (code ${result.code}): ${result.stderr}`,
    );
    const report = JSON.parse(result.stdout) as BiomeJsonReport;
    return { code: result.code, diagnostics: report.diagnostics ?? [] };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("biome.json blocks launcher internal imports with actionable guidance", async () => {
  const fixtures = {
    "rel-src.ts":
      'import { createServer } from "../packages/launcher/src/api.ts";\nexport { createServer };\n',
    "dot-src.ts":
      'import { spawnServer } from "./packages/launcher/src/process.ts";\nexport { spawnServer };\n',
    "dist-src.ts":
      'import { createServer } from "../dist/npm-launcher/src/api.js";\nexport { createServer };\n',
    "pkg-subpath.ts":
      'import { resolveBinary } from "@deerdaily/bot-api/src/binary.js";\nexport { resolveBinary };\n',
    "dynamic-import.ts":
      'export const load = () => import("../packages/launcher/src/api.ts");\n',
    "reexport-src.ts":
      'export { spawnServer } from "../packages/launcher/src/process.ts";\n',
  };

  const { code, diagnostics } = await lintFixtures(fixtures);
  assert.notEqual(code, 0, "Expected restricted launcher imports to fail lint");

  for (const filename of Object.keys(fixtures)) {
    const matches = diagnostics.filter(
      (d) =>
        basename(d.location?.path ?? "") === filename &&
        d.category === "lint/style/noRestrictedImports",
    );
    assert.equal(
      matches.length,
      1,
      `Expected 1 noRestrictedImports diagnostic for ${filename}, got ${JSON.stringify(matches)}`,
    );
    const diagnostic = matches[0];
    assert.ok(diagnostic);
    assert.equal(diagnostic.severity, "error");
    assert.match(diagnostic.message ?? "", /packages\/launcher\/mod\.ts/);
    assert.match(diagnostic.message ?? "", /@deerdaily\/bot-api/);
  }
});

test("biome.json blocks shell-executing and namespace/default child_process imports", async () => {
  const fixtures = {
    "node-exec.ts":
      'import { exec } from "node:child_process";\nexport { exec };\n',
    "node-exec-sync.ts":
      'import { execSync } from "node:child_process";\nexport { execSync };\n',
    "bare-exec.ts": 'import { exec } from "child_process";\nexport { exec };\n',
    "namespace-cp.ts":
      'import * as cp from "node:child_process";\nexport { cp };\n',
    "default-cp.ts": 'import cp from "node:child_process";\nexport { cp };\n',
    "dynamic-exec.ts":
      'export async function run() {\n  const { exec } = await import("node:child_process");\n  return exec;\n}\n',
    "dynamic-ns-cp.ts":
      'export async function run() {\n  const cp = await import("node:child_process");\n  return cp;\n}\n',
  };

  const { code, diagnostics } = await lintFixtures(fixtures);
  assert.notEqual(
    code,
    0,
    "Expected restricted child_process imports to fail lint",
  );

  for (const filename of Object.keys(fixtures)) {
    const matches = diagnostics.filter(
      (d) =>
        basename(d.location?.path ?? "") === filename &&
        d.category === "lint/style/noRestrictedImports",
    );
    assert.equal(
      matches.length,
      1,
      `Expected 1 noRestrictedImports diagnostic for ${filename}, got ${JSON.stringify(matches)}`,
    );
    const diagnostic = matches[0];
    assert.ok(diagnostic);
    assert.equal(diagnostic.severity, "error");
    assert.match(diagnostic.message ?? "", /scripts\/command\.ts/);
    assert.match(diagnostic.message ?? "", /shell: false/);
  }
});

test("biome.json allows public launcher entrypoints, launcher-internal relative imports, and safe child_process imports", async () => {
  const { code, diagnostics } = await lintFixtures({
    "public-mod.ts":
      'import { startBotApiServer } from "../packages/launcher/mod.ts";\nexport { startBotApiServer };\n',
    "public-pkg.ts":
      'import { startBotApiServer } from "@deerdaily/bot-api";\nexport { startBotApiServer };\n',
    "internal-relative.ts":
      'import { createServer } from "./src/api.ts";\nexport { createServer };\n',
    "safe-child-process.ts":
      'import { execFile, execFileSync, type SpawnOptions, spawn } from "node:child_process";\nexport type Opts = SpawnOptions;\nexport { execFile, execFileSync, spawn };\n',
  });

  assert.equal(
    code,
    0,
    `Expected valid imports to pass lint, got: ${JSON.stringify(diagnostics)}`,
  );
  assert.deepEqual(diagnostics, []);
});
