import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { isMain } from "./command.ts";
import {
  readBinaryManifest,
  readLauncherManifest,
  readUpstreamPin,
} from "./manifests.ts";
import {
  LAUNCHER_PACKAGE,
  PACKAGE_SCOPE,
  TARGETS,
  targetFor,
} from "./targets.ts";
import { binaryVersionPattern } from "./versions.ts";

export const MATRIX_WORKFLOWS = [
  ".github/workflows/build-binaries.yml",
  ".github/workflows/smoke.yml",
] as const;

export function expectedOptionalDependencies(
  version: string,
): Record<string, string> {
  return Object.fromEntries(
    TARGETS.map((target) => [target.packageName, version]),
  );
}

function leadingSpaces(
  line: string,
  source: string,
  lineNumber: number,
): number {
  let count = 0;
  while (count < line.length) {
    const ch = line[count];
    if (ch === " ") {
      count++;
    } else if (ch === "\t") {
      throw new Error(`Unexpected tab indentation in ${source}:${lineNumber}`);
    } else {
      break;
    }
  }
  return count;
}

function stripYamlComment(text: string): string {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === "\\") {
        i++;
      } else if (ch === '"') {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
        } else {
          quote = undefined;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(text[i - 1] ?? ""))) {
      return text.slice(0, i);
    }
  }
  return text;
}

function parseYamlScalar(
  raw: string,
  source: string,
  lineNumber: number,
): string {
  const trimmed = stripYamlComment(raw).trim();
  assert.ok(
    trimmed.length > 0,
    `Missing scalar value in ${source}:${lineNumber}`,
  );
  assert.ok(
    !trimmed.includes("${{") && !trimmed.includes("}}"),
    `Dynamic GitHub Actions expression is not supported in ${source}:${lineNumber}`,
  );

  if (trimmed.startsWith('"')) {
    let i = 1;
    let escaped = false;
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        break;
      }
      i++;
    }
    assert.ok(
      i < trimmed.length && trimmed[i] === '"',
      `Unterminated double-quoted string in ${source}:${lineNumber}`,
    );
    assert.equal(
      trimmed.slice(i + 1).trim(),
      "",
      `Unexpected trailing tokens after quoted value in ${source}:${lineNumber}`,
    );
    const parsed: unknown = JSON.parse(trimmed.slice(0, i + 1));
    assert.equal(typeof parsed, "string");
    assert.ok(
      (parsed as string).length > 0,
      `Empty target value in ${source}:${lineNumber}`,
    );
    return parsed as string;
  }

  if (trimmed.startsWith("'")) {
    let i = 1;
    let value = "";
    let closed = false;
    while (i < trimmed.length) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          value += "'";
          i += 2;
          continue;
        }
        closed = true;
        i++;
        break;
      }
      value += trimmed[i];
      i++;
    }
    assert.ok(
      closed,
      `Unterminated single-quoted string in ${source}:${lineNumber}`,
    );
    assert.equal(
      trimmed.slice(i).trim(),
      "",
      `Unexpected trailing tokens after quoted value in ${source}:${lineNumber}`,
    );
    assert.ok(
      value.length > 0,
      `Empty target value in ${source}:${lineNumber}`,
    );
    return value;
  }

  assert.ok(
    !/^[&*[{|>!%@`]/.test(trimmed),
    `Unsupported YAML syntax in ${source}:${lineNumber}: ${trimmed}`,
  );
  assert.ok(
    !/[\s[\]{}]/.test(trimmed),
    `Unsupported target value in ${source}:${lineNumber}: ${trimmed}`,
  );
  return trimmed;
}

function rejectUnsupportedMatrixSyntax(
  trimmed: string,
  source: string,
  lineNumber: number,
): void {
  const withoutComment = stripYamlComment(trimmed);
  assert.ok(
    !withoutComment.includes("${{") && !withoutComment.includes("}}"),
    `Dynamic GitHub Actions expression is not supported inside matrix in ${source}:${lineNumber}`,
  );
  // Strip quoted strings before scanning for YAML anchors/aliases/flow markers.
  const codeOnly = withoutComment
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:''|[^'])*'/g, "''");
  assert.ok(
    !/(?:^|[\s:,-])[&*][A-Za-z0-9_-]+/.test(codeOnly),
    `YAML anchors and aliases are not supported inside matrix in ${source}:${lineNumber}`,
  );
  assert.ok(
    !/[[\]{}]/.test(codeOnly),
    `YAML flow style is not supported inside matrix in ${source}:${lineNumber}`,
  );
}

function assertFlatItemScalarValue(
  raw: string,
  source: string,
  lineNumber: number,
): void {
  const value = stripYamlComment(raw).trim();
  assert.ok(
    value.length > 0,
    `Nested mappings or empty values are not supported inside matrix.include in ${source}:${lineNumber}`,
  );
  assert.ok(
    !/^[|>]/.test(value),
    `Block scalars are not supported inside matrix.include in ${source}:${lineNumber}`,
  );
}

/**
 * Extracts `target` values from a workflow's `matrix.include` list.
 * Fails closed on flow style, anchors/aliases, expressions, extra matrix keys,
 * multiple matrix blocks, nested/multiline item entries, or include items
 * missing/duplicating `target`.
 */
export function extractWorkflowMatrixTargets(
  yamlText: string,
  source = "workflow",
): string[] {
  const lines = yamlText.split(/\r?\n/);
  const matrixLines: Array<{ index: number; indent: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const indent = leadingSpaces(line, source, i + 1);
    const withoutComment = stripYamlComment(trimmed).trim();
    if (/^matrix\s*:(?=[ \t]|$)/.test(withoutComment)) {
      const afterColon = withoutComment
        .slice(withoutComment.indexOf(":") + 1)
        .trim();
      assert.equal(
        afterColon,
        "",
        `Expected block mapping under matrix: in ${source}:${i + 1}`,
      );
      matrixLines.push({ index: i, indent });
    }
  }

  assert.equal(
    matrixLines.length,
    1,
    `Expected exactly one matrix: block in ${source}, found ${matrixLines.length}`,
  );

  const matrix = matrixLines[0];
  assert.ok(matrix);
  const targets: string[] = [];

  let includeIndent: number | undefined;
  let itemIndent: number | undefined;
  let inInclude = false;
  let inItem = false;
  let currentItemKeyIndent: number | undefined;
  let currentItemTarget: string | undefined;
  let currentItemLine = 0;

  const finalizeItem = () => {
    if (!inItem) return;
    assert.ok(
      currentItemTarget !== undefined,
      `Matrix include item starting at ${source}:${currentItemLine} is missing target`,
    );
    targets.push(currentItemTarget);
    inItem = false;
    currentItemKeyIndent = undefined;
    currentItemTarget = undefined;
  };

  for (let i = matrix.index + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const lineNumber = i + 1;
    const indent = leadingSpaces(line, source, lineNumber);
    if (indent <= matrix.indent) break;

    rejectUnsupportedMatrixSyntax(trimmed, source, lineNumber);

    if (!inInclude) {
      const keyMatch = trimmed.match(/^([A-Za-z0-9_-]+)\s*:(?=[ \t]|$)(.*)$/);
      assert.ok(
        keyMatch,
        `Unexpected line inside matrix: in ${source}:${lineNumber}: ${trimmed}`,
      );
      const key = keyMatch[1];
      const rest = stripYamlComment(keyMatch[2] ?? "").trim();
      assert.equal(
        key,
        "include",
        `Unsupported matrix key "${key}" in ${source}:${lineNumber}; only matrix.include is supported`,
      );
      assert.equal(
        rest,
        "",
        `Expected block sequence under matrix.include in ${source}:${lineNumber}`,
      );
      includeIndent = indent;
      inInclude = true;
      continue;
    }

    assert.ok(includeIndent !== undefined);

    if (indent <= includeIndent && !trimmed.startsWith("-")) {
      finalizeItem();
      const keyMatch = trimmed.match(/^([A-Za-z0-9_-]+)\s*:/);
      assert.fail(
        `Unsupported matrix key "${keyMatch?.[1] ?? trimmed}" in ${source}:${lineNumber}; only matrix.include is supported`,
      );
    }

    if (itemIndent === undefined) {
      assert.ok(
        trimmed === "-" || trimmed.startsWith("- "),
        `Expected sequence item under matrix.include in ${source}:${lineNumber}`,
      );
      itemIndent = indent;
    }

    if (indent === itemIndent) {
      assert.ok(
        trimmed === "-" || trimmed.startsWith("- "),
        `Expected sequence item under matrix.include in ${source}:${lineNumber}`,
      );
      finalizeItem();
      inItem = true;
      currentItemLine = lineNumber;
      const afterDash = trimmed.slice(1);
      const remainder = stripYamlComment(afterDash).trim();
      if (remainder !== "") {
        const leadingAfterDash =
          afterDash.length - afterDash.trimStart().length;
        currentItemKeyIndent = indent + 1 + leadingAfterDash;
        const kv = afterDash
          .trimStart()
          .match(/^([A-Za-z0-9_-]+)\s*:(?=[ \t]|$)(.*)$/);
        assert.ok(
          kv,
          `Expected mapping entry in matrix.include item in ${source}:${lineNumber}`,
        );
        if (kv[1] === "target") {
          currentItemTarget = parseYamlScalar(kv[2] ?? "", source, lineNumber);
        } else {
          assertFlatItemScalarValue(kv[2] ?? "", source, lineNumber);
        }
      }
      continue;
    }

    assert.ok(
      indent > itemIndent && inItem,
      `Unexpected indentation inside matrix.include in ${source}:${lineNumber}`,
    );
    if (currentItemKeyIndent === undefined) {
      currentItemKeyIndent = indent;
    }
    assert.equal(
      indent,
      currentItemKeyIndent,
      `Unexpected indentation inside matrix.include item in ${source}:${lineNumber}; nested mappings and multiline values are not supported`,
    );
    const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:(?=[ \t]|$)(.*)$/);
    assert.ok(
      kv,
      `Expected flat key: value mapping entry in matrix.include item in ${source}:${lineNumber}`,
    );
    if (kv[1] === "target") {
      assert.equal(
        currentItemTarget,
        undefined,
        `Duplicate target key in matrix.include item at ${source}:${lineNumber}`,
      );
      currentItemTarget = parseYamlScalar(kv[2] ?? "", source, lineNumber);
    } else {
      assertFlatItemScalarValue(kv[2] ?? "", source, lineNumber);
    }
  }

  finalizeItem();
  assert.ok(inInclude, `Missing matrix.include block in ${source}`);
  assert.ok(
    targets.length > 0,
    `Expected at least one target in matrix.include in ${source}`,
  );
  return targets;
}

export async function checkWorkflowMatrices(root = "."): Promise<void> {
  const expected = TARGETS.map((target) => target.id).sort();
  for (const workflow of MATRIX_WORKFLOWS) {
    const path = join(root, workflow);
    const yamlText = await readFile(path, "utf8");
    const found = extractWorkflowMatrixTargets(yamlText, workflow);
    const unique = new Set(found);
    assert.equal(
      unique.size,
      found.length,
      `Duplicate target entries in ${workflow}: ${found.join(", ")}`,
    );
    assert.deepEqual(
      [...unique].sort(),
      expected,
      `${workflow} matrix targets must match TARGETS in packages/launcher/src/targets.ts`,
    );
  }
}

export async function checkVersions(root = "."): Promise<void> {
  const pin = await readUpstreamPin(join(root, "upstream.json"));
  assert.match(pin.version, binaryVersionPattern);
  assert.match(pin.ref, /^[a-f0-9]{40}$/);
  assert.match(PACKAGE_SCOPE, /^@[^/]+$/);
  assert.ok(LAUNCHER_PACKAGE.startsWith(`${PACKAGE_SCOPE}/`));
  assert.equal(
    new Set(TARGETS.map((target) => target.id)).size,
    TARGETS.length,
    "Target ids must be unique",
  );
  const launcher = await readLauncherManifest(
    join(root, "packages/launcher/package.json"),
  );
  assert.equal(launcher.name, LAUNCHER_PACKAGE);
  assert.equal(
    launcher.dependencies,
    undefined,
    "Launcher package.json must not declare runtime dependencies",
  );
  assert.deepEqual(
    launcher.optionalDependencies,
    expectedOptionalDependencies(pin.version),
    `Launcher package.json optionalDependencies must match the supported targets at ${pin.version}`,
  );
  for (const target of TARGETS) {
    assert.equal(target.id, `${target.os}-${target.cpu}`);
    assert.equal(targetFor(target.os, target.cpu), target.id);
    assert.equal(target.packageName, `${LAUNCHER_PACKAGE}-${target.id}`);
    const ext = extname(target.binaryName);
    const stem = basename(target.binaryName, ext);
    assert.equal(target.releaseAssetName, `${stem}-${target.id}${ext}`);
    const pkg = await readBinaryManifest(
      join(root, `packages/binaries/${target.id}/package.json`),
    );
    assert.equal(pkg.name, target.packageName);
    assert.equal(pkg.version, pin.version);
    assert.deepEqual(pkg.os, [target.os]);
    assert.deepEqual(pkg.cpu, [target.cpu]);
    assert.equal(pkg.libc, undefined);
  }
  console.log(`Binary packages and launcher pins agree: ${pin.version}`);
}

if (isMain(import.meta)) {
  await checkVersions();
  await checkWorkflowMatrices();
}
