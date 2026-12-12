import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runCommand } from "./command.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIOME_BIN = createRequire(import.meta.url).resolve(
  "@biomejs/biome/bin/biome",
);

interface BiomeDiagnostic {
  category?: string;
  severity?: string;
  message?: string;
  location?: { path?: string };
}

test("biome.json enforces launcher-internal and child_process import boundaries with actionable guidance", async () => {
  const cases: Record<string, { source: string; expectError?: RegExp }> = {
    "scripts/bad-launcher-rel.ts": {
      source:
        'import { createServer } from "../packages/launcher/src/api.ts";\nexport { createServer };\n',
      expectError: /packages\/launcher\/mod\.ts[\s\S]*@deerdaily\/bot-api/,
    },
    "scripts/bad-launcher-dist.ts": {
      source:
        'export { spawnServer } from "../dist/npm-launcher/src/process.js";\n',
      expectError: /packages\/launcher\/mod\.ts/,
    },
    "scripts/bad-launcher-subpath.ts": {
      source:
        'export const load = () => import("@deerdaily/bot-api/src/binary.js");\n',
      expectError: /@deerdaily\/bot-api/,
    },
    "scripts/bad-script-spawn.ts": {
      source:
        'import { spawn } from "node:child_process";\nexport { spawn };\n',
      expectError: /scripts\/command\.ts/,
    },
    "scripts/bad-script-bare-cp.ts": {
      source: 'export const load = () => import("child_process");\n',
      expectError: /scripts\/command\.ts/,
    },
    "packages/launcher/bad-exec.ts": {
      source: 'import { exec } from "node:child_process";\nexport { exec };\n',
      expectError: /shell: false/,
    },
    "packages/launcher/bad-ns-cp.ts": {
      source: 'import * as cp from "node:child_process";\nexport { cp };\n',
      expectError: /scripts\/command\.ts/,
    },
    "scripts/ok-public.ts": {
      source:
        'import { startBotApiServer } from "../packages/launcher/mod.ts";\nexport { startBotApiServer };\n',
    },
    "packages/launcher/ok-internal.ts": {
      source:
        'import { spawn } from "node:child_process";\nimport { createServer } from "./src/api.ts";\nexport { createServer, spawn };\n',
    },
  };

  const root = await mkdtemp(join(tmpdir(), "bot-api-biome-config-"));
  try {
    await copyFile(join(REPO_ROOT, "biome.json"), join(root, "biome.json"));
    await copyFile(join(REPO_ROOT, ".gitignore"), join(root, ".gitignore"));
    const paths: string[] = [];
    for (const [relPath, { source }] of Object.entries(cases)) {
      const fullPath = join(root, relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, source, "utf8");
      paths.push(relPath);
    }

    const result = await runCommand(
      process.execPath,
      [BIOME_BIN, "lint", "--reporter=json", ...paths],
      { cwd: root },
    );
    assert.notEqual(result.code, 0);
    const report = JSON.parse(result.stdout) as {
      diagnostics?: BiomeDiagnostic[];
    };
    const restricted = (report.diagnostics ?? []).filter(
      (d) => d.category === "lint/style/noRestrictedImports",
    );

    for (const [relPath, { expectError }] of Object.entries(cases)) {
      const matches = restricted.filter(
        (d) =>
          relative(root, join(root, d.location?.path ?? "")).replaceAll(
            "\\",
            "/",
          ) === relPath,
      );
      if (expectError) {
        assert.ok(matches.length >= 1, `Expected diagnostic for ${relPath}`);
        assert.equal(matches[0]?.severity, "error");
        assert.match(matches[0]?.message ?? "", expectError);
      } else {
        assert.deepEqual(
          matches,
          [],
          `Unexpected diagnostic for ${relPath}: ${JSON.stringify(matches)}`,
        );
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
