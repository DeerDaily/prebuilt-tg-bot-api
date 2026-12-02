import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { targetFor } from "./index.js";

test("all five supported targets", () => {
  for (const arch of ["x64", "arm64"]) {
    assert.equal(targetFor("linux", arch), `linux-${arch}`);
    assert.equal(targetFor("darwin", arch), `darwin-${arch}`);
  }
  assert.equal(targetFor("win32", "x64"), "win32-x64");
});

test("unsupported targets name the failing platform", () => {
  for (
    const [os, arch] of [
      ["win32", "arm64"],
      ["linux", "ia32"],
      ["freebsd", "x64"],
    ]
  ) {
    assert.throws(() => targetFor(os, arch), new RegExp(`${os}-${arch}`));
  }
});

let hostTarget;
try {
  hostTarget = targetFor(process.platform, process.arch);
} catch {
  // Unsupported hosts still run targetFor() tests above.
}

test("resolves the installed platform binary and rejects missing ones", {
  skip: !hostTarget,
}, async () => {
  const executable = process.platform === "win32"
    ? "telegram-bot-api.exe"
    : "telegram-bot-api";
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "bot-api-meta-")));
  try {
    const pkg = join(
      root,
      "node_modules",
      "@deerdaily",
      `bot-api-${hostTarget}`,
    );
    fs.mkdirSync(join(pkg, "bin"), { recursive: true });
    fs.writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({
        name: `@deerdaily/bot-api-${hostTarget}`,
        main: "index.js",
      }),
    );
    fs.writeFileSync(join(pkg, "index.js"), "");
    const binary = join(pkg, "bin", executable);
    fs.copyFileSync(
      new URL("./index.js", import.meta.url),
      join(root, "index.js"),
    );
    const resolver = await import(pathToFileURL(join(root, "index.js")).href);

    assert.throws(
      () => resolver.resolveBinaryPath(),
      new RegExp(`Cannot resolve @deerdaily/bot-api-${hostTarget}`),
    );
    fs.writeFileSync(binary, "");
    assert.equal(resolver.resolveBinaryPath(), binary);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
