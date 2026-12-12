import {
  chmod,
  copyFile,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import type ts from "typescript";
import { checkVersions } from "./check-versions.ts";
import { command, isMain } from "./command.ts";
import { readLauncherManifest } from "./manifests.ts";

function isRewritableRelativeTs(specifier: string): boolean {
  return (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    specifier.endsWith(".ts") &&
    !specifier.endsWith(".d.ts")
  );
}

export async function rewriteDeclarationSpecifiers(
  source: string,
): Promise<string> {
  const { default: ts } = await import("typescript");
  const sourceFile = ts.createSourceFile(
    "declaration.d.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const edits: Array<{ start: number; end: number; replacement: string }> = [];

  const record = (node: ts.Node | undefined): void => {
    if (!node || !ts.isStringLiteral(node)) return;
    if (!isRewritableRelativeTs(node.text)) return;
    const start = node.getStart(sourceFile);
    const end = node.getEnd();
    const raw = source.slice(start, end);
    const quote = raw[0];
    const inner = raw.slice(1, -1);
    const replacement =
      (quote === '"' || quote === "'") &&
      raw.endsWith(quote) &&
      inner.endsWith(".ts")
        ? `${raw.slice(0, -4)}.js${quote}`
        : JSON.stringify(`${node.text.slice(0, -3)}.js`);
    edits.push({ start, end, replacement });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      record(node.moduleSpecifier);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument)
    ) {
      record(node.argument.literal);
    } else if (ts.isExternalModuleReference(node)) {
      record(node.expression);
    } else if (ts.isModuleDeclaration(node)) {
      record(node.name);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  if (edits.length === 0) return source;
  edits.sort((a, b) => a.start - b.start);

  let result = "";
  let cursor = 0;
  for (const edit of edits) {
    result += source.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  result += source.slice(cursor);
  return result;
}

export async function rewriteDeclarationFiles(
  directory: string,
): Promise<void> {
  for (const entry of await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !entry.name.endsWith(".d.ts")) continue;
    const path = join(entry.parentPath, entry.name);
    const source = await readFile(path, "utf8");
    const rewritten = await rewriteDeclarationSpecifiers(source);
    if (rewritten !== source) {
      await writeFile(path, rewritten);
    }
  }
}

export async function buildLauncher(): Promise<void> {
  await checkVersions();
  const manifest = await readLauncherManifest("packages/launcher/package.json");

  await rm("dist/npm-launcher", { recursive: true, force: true });
  const tsc = fileURLToPath(
    new URL("../node_modules/typescript/bin/tsc", import.meta.url),
  );
  await command(process.execPath, [tsc, "-p", "tsconfig.build.json"]);
  // TypeScript's rewriteRelativeImportExtensions rewrites JS emit but leaves
  // relative .ts specifiers in declaration files.
  await rewriteDeclarationFiles("dist/npm-launcher");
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
