import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { planUpstreamUpdate, type UpstreamTag } from "./upstream-watch.ts";

const sha = (hex: string) => hex.repeat(40);

test("planUpstreamUpdate picks the highest numeric semver tag, resolves it via commits API, and skips CMake fallback", async () => {
  const resolvedTags: string[] = [];
  let cmakeCalls = 0;
  const tags: UpstreamTag[] = [
    { name: "not-a-release", commit: { sha: sha("1") } },
    { name: "v9.2", commit: { sha: sha("2") } },
    { name: "v9.10", commit: { sha: sha("3") } },
    { name: "v9.9.5", commit: { sha: sha("4") } },
  ];

  const plan = await planUpstreamUpdate("9.2.0", tags, {
    resolveTagCommit: (tag) => {
      resolvedTags.push(tag);
      return Promise.resolve(sha("f"));
    },
    readCmakeAtHead: () => {
      cmakeCalls++;
      return Promise.reject(new Error("must not call readCmakeAtHead"));
    },
  });

  assert.deepEqual(plan, {
    changed: true,
    ref: sha("f"),
    version: "9.10.0",
    tag: "v9.10",
  });
  assert.deepEqual(resolvedTags, ["v9.10"]);
  assert.equal(cmakeCalls, 0);
});

test("planUpstreamUpdate returns no-op without resolving tag commit when highest tag is equal or older (including -build.N pin)", async () => {
  let resolveCalls = 0;
  let cmakeCalls = 0;
  const io = {
    resolveTagCommit: () => {
      resolveCalls++;
      return Promise.reject(new Error("must not resolve tag on no-op"));
    },
    readCmakeAtHead: () => {
      cmakeCalls++;
      return Promise.reject(new Error("must not read CMake on tag path"));
    },
  };

  assert.deepEqual(
    await planUpstreamUpdate(
      "10.3.0",
      [{ name: "v10.3", commit: { sha: sha("1") } }],
      io,
    ),
    { changed: false },
  );
  assert.deepEqual(
    await planUpstreamUpdate(
      "10.3.0-build.2",
      [{ name: "v10.3", commit: { sha: sha("1") } }],
      io,
    ),
    { changed: false },
  );
  assert.deepEqual(
    await planUpstreamUpdate(
      "10.4.0",
      [{ name: "v10.3.9", commit: { sha: sha("1") } }],
      io,
    ),
    { changed: false },
  );
  assert.equal(resolveCalls, 0);
  assert.equal(cmakeCalls, 0);
});

test("planUpstreamUpdate falls back to CMakeLists.txt when no version tags exist", async () => {
  let resolveCalls = 0;
  const nonVersionTags: UpstreamTag[] = [
    { name: "nightly", commit: { sha: sha("1") } },
  ];

  const bumped = await planUpstreamUpdate("10.3.0", nonVersionTags, {
    resolveTagCommit: () => {
      resolveCalls++;
      return Promise.reject(new Error("must not resolve tag on CMake path"));
    },
    readCmakeAtHead: () =>
      Promise.resolve({
        ref: sha("a"),
        text: "project(TelegramBotApi VERSION 10.4 LANGUAGES CXX)\n",
      }),
  });
  assert.deepEqual(bumped, {
    changed: true,
    ref: sha("a"),
    version: "10.4.0",
    tag: null,
  });

  const unchanged = await planUpstreamUpdate("10.4.0-build.1", [], {
    resolveTagCommit: () => {
      resolveCalls++;
      return Promise.reject(new Error("must not resolve tag on CMake path"));
    },
    readCmakeAtHead: () =>
      Promise.resolve({
        ref: sha("b"),
        text: "project(TelegramBotApi VERSION 10.4 LANGUAGES CXX)\n",
      }),
  });
  assert.deepEqual(unchanged, { changed: false });

  await assert.rejects(
    () =>
      planUpstreamUpdate("10.4.0", [], {
        resolveTagCommit: () => {
          resolveCalls++;
          return Promise.reject(new Error("must not resolve tag"));
        },
        readCmakeAtHead: () =>
          Promise.resolve({
            ref: sha("c"),
            text: "cmake_minimum_required(VERSION 3.16)\n",
          }),
      }),
    /Upstream CMake version declaration changed; manual review required/,
  );

  assert.equal(resolveCalls, 0);
});

function collectRuntimeModuleSpecifiers(
  filePath: string,
  source: string,
): string[] {
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    // Node native type stripping erases only declaration-level `import type` /
    // `export type`; `import { type X } from "pkg"` leaves a runtime import.
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      assert.ok(
        ts.isStringLiteral(node.moduleSpecifier),
        `Expected string literal import specifier in ${filePath}`,
      );
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      !node.isTypeOnly
    ) {
      assert.ok(
        ts.isStringLiteral(node.moduleSpecifier),
        `Expected string literal export specifier in ${filePath}`,
      );
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly) {
      assert.fail(
        `${filePath}: avoid import= in pre-install CI scripts; use static ESM imports`,
      );
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      assert.fail(
        `${filePath}: avoid dynamic import() in pre-install CI scripts; use static imports or move dependency-using code after npm ci`,
      );
    } else if (
      ts.isIdentifier(node) &&
      (node.text === "createRequire" ||
        (node.text === "require" &&
          !(
            ts.isPropertyAccessExpression(node.parent) &&
            node.parent.name === node
          )))
    ) {
      assert.fail(
        `${filePath}: avoid ${node.text} in pre-install CI scripts; use static Node built-in imports`,
      );
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return specifiers;
}

test("pre-install CI scripts transitively use only static Node built-in and relative imports", async () => {
  assert.throws(
    () =>
      collectRuntimeModuleSpecifiers(
        "fixture.ts",
        'import * as M from "node:module";\nexport const load = () => M.createRequire(import.meta.url)("yaml");\n',
      ),
    /createRequire/,
  );

  const visited = new Set<string>();
  const queue = [
    resolve("scripts/targets.ts"),
    resolve("scripts/upstream-watch.ts"),
    resolve("scripts/stage-binaries.ts"),
  ];

  while (queue.length > 0) {
    const file = queue.shift();
    if (!file || visited.has(file)) continue;
    visited.add(file);
    const source = await readFile(file, "utf8");
    for (const specifier of collectRuntimeModuleSpecifiers(file, source)) {
      if (specifier.startsWith("node:")) continue;
      assert.ok(
        specifier.startsWith("./") || specifier.startsWith("../"),
        `${file} imports non-builtin specifier ${JSON.stringify(specifier)}; pre-install CI scripts run before npm ci`,
      );
      queue.push(resolve(dirname(file), specifier));
    }
  }
});
