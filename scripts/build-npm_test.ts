import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  rewriteDeclarationFiles,
  rewriteDeclarationSpecifiers,
} from "./build-npm.ts";

test("rewriteDeclarationSpecifiers rewrites relative .ts module specifiers", async () => {
  const input = [
    'export type { BotApiOptions } from "./src/api.ts";',
    "export * from '../shared/types.ts';",
    "import type { Target } from './targets.ts';",
    'import "./side-effect.ts";',
    'export type Lazy = import("./lazy.ts").Value;',
    'export type Spaced = import( "../nested/item.ts" ).Item;',
    "export type Single = import('./single.ts').One;",
    'export { apostrophe } from "./it\'s.ts";',
    "export { quoted } from './a\"b.ts';",
    'import legacy = require("./legacy.ts");',
    'declare module "./augment.ts" { interface Extra { ok: true } }',
    "export type Legacy = typeof legacy;",
  ].join("\n");

  const expected = [
    'export type { BotApiOptions } from "./src/api.js";',
    "export * from '../shared/types.js';",
    "import type { Target } from './targets.js';",
    'import "./side-effect.js";',
    'export type Lazy = import("./lazy.js").Value;',
    'export type Spaced = import( "../nested/item.js" ).Item;',
    "export type Single = import('./single.js').One;",
    'export { apostrophe } from "./it\'s.js";',
    "export { quoted } from './a\"b.js';",
    'import legacy = require("./legacy.js");',
    'declare module "./augment.js" { interface Extra { ok: true } }',
    "export type Legacy = typeof legacy;",
  ].join("\n");

  assert.equal(await rewriteDeclarationSpecifiers(input), expected);
});

test("rewriteDeclarationSpecifiers preserves string literals, comments, and non-.ts specifiers", async () => {
  const input = [
    '/** See "./src/api.ts" or `import "./fake.ts"` or `from "./fake.ts"`. */',
    'export declare const ENTRY: "./cli.ts";',
    "export type Literal = \"import('./worker.ts')\";",
    "export type FromLiteral = 'loaded from \"./worker.ts\"';",
    'export type { AlreadyJs } from "./already.js";',
    'export type { Decl } from "./types.d.ts";',
    'export type { Mts } from "./module.mts";',
    'export type { Tsx } from "./component.tsx";',
    'export type { Bare } from "pkg/index.ts";',
    "export type { Mismatched } from \"./bad.ts';",
  ].join("\n");

  assert.equal(await rewriteDeclarationSpecifiers(input), input);
});

test("rewriteDeclarationFiles rewrites nested .d.ts files without altering other files", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-api-dts-rewrite-"));
  try {
    await mkdir(join(root, "src", "nested"), { recursive: true });
    const topDts = join(root, "mod.d.ts");
    const nestedDts = join(root, "src", "nested", "helper.d.ts");
    const untouchedDts = join(root, "src", "plain.d.ts");
    const jsFile = join(root, "src", "runtime.js");

    await writeFile(topDts, 'export { a } from "./src/nested/helper.ts";\n');
    await writeFile(nestedDts, 'export type { B } from "../plain.ts";\n');
    await writeFile(untouchedDts, "export interface B { ok: boolean }\n");
    await writeFile(jsFile, 'export { a } from "./nested/helper.ts";\n');

    await rewriteDeclarationFiles(root);

    assert.equal(
      await readFile(topDts, "utf8"),
      'export { a } from "./src/nested/helper.js";\n',
    );
    assert.equal(
      await readFile(nestedDts, "utf8"),
      'export type { B } from "../plain.js";\n',
    );
    assert.equal(
      await readFile(untouchedDts, "utf8"),
      "export interface B { ok: boolean }\n",
    );
    assert.equal(
      await readFile(jsFile, "utf8"),
      'export { a } from "./nested/helper.ts";\n',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
