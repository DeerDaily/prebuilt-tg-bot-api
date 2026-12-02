import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { command, windowsNpmInvocation } from "./command.ts";

function execOutput(executable: string, argv: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(executable, argv, { encoding: "utf8" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

test("Windows npm follows PATH and a global CLI upgrade without using a shell", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-api-npm-resolution-"));
  const user = join(root, "user tools"),
    bundled = join(root, "bundled"),
    upgraded = join(root, "global upgrade");
  const cli = (directory: string) =>
    join(directory, "node_modules", "npm", "bin", "npm-cli.js");
  try {
    for (const directory of [user, bundled, upgraded]) {
      await mkdir(join(directory, "node_modules", "npm", "bin"), {
        recursive: true,
      });
      await writeFile(join(directory, "npm.cmd"), "fixture shim");
      await writeFile(
        cli(directory),
        "console.log(JSON.stringify(process.argv.slice(2)))",
      );
    }
    const args = ["stage", "view", "literal & text", "$(not-a-command)"];
    assert.deepEqual((await windowsNpmInvocation(args, [user, bundled])).argv, [
      cli(user),
      ...args,
    ]);
    await writeFile(
      join(user, "node_modules", "npm", "bin", "npm-prefix.js"),
      `console.log(${JSON.stringify(upgraded)})`,
    );
    const selected = await windowsNpmInvocation(args, [user, bundled]);
    assert.deepEqual(selected.argv, [cli(upgraded), ...args]);
    const stdout = await execOutput(selected.executable, selected.argv);
    assert.deepEqual(JSON.parse(stdout), args);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function npmFixture(
  directory: string,
  prefixSource: string,
): Promise<string> {
  const bin = join(directory, "node_modules", "npm", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(directory, "npm.cmd"), "fixture shim");
  await writeFile(join(bin, "npm-prefix.js"), prefixSource);
  const cli = join(bin, "npm-cli.js");
  await writeFile(cli, 'console.log("selected fixture CLI")');
  return cli;
}

test("Windows npm uses the current Node runtime when a different paired node exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-api-npm-runtime-"));
  try {
    await npmFixture(root, `console.log(${JSON.stringify(root)})`);
    // A paired node.exe next to npm.cmd must not be executed.
    await writeFile(
      join(root, "node.exe"),
      "unselected runtime fixture",
    );
    const invocation = await windowsNpmInvocation([], [root]);
    assert.equal(invocation.executable, process.execPath);
    const stdout = await execOutput(invocation.executable, invocation.argv);
    assert.equal(stdout.trim(), "selected fixture CLI");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows npm prefix selection uses the final command's working directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-api-npm-cwd-"));
  const install = join(root, "install"),
    cwd = join(root, "package"),
    upgraded = join(root, "upgrade");
  const previousPath = process.env.PATH;
  try {
    const expected = await npmFixture(upgraded, 'console.log("")');
    await npmFixture(
      install,
      'console.log(require("node:fs").readFileSync("npm-prefix-fixture.txt", "utf8"))',
    );
    await mkdir(cwd);
    await writeFile(join(cwd, "npm-prefix-fixture.txt"), upgraded);
    const selected = await windowsNpmInvocation([], [install], cwd);
    assert.equal(selected.argv[0], expected);
    if (process.platform === "win32") {
      process.env.PATH = `${install};${previousPath ?? ""}`;
      assert.equal(
        (await command("npm", [], { cwd })).trim(),
        "selected fixture CLI",
      );
    }
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});
