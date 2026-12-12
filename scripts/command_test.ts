import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  command,
  isMain,
  mergeEnv,
  runCommand,
  windowsNpmInvocation,
} from "./command.ts";

function execOutput(executable: string, argv: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(executable, argv, { encoding: "utf8" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

test("Windows npm follows PATH, uses the current Node runtime, and honors global CLI upgrades without a shell", async () => {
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
    // A paired node.exe next to npm.cmd must not be executed.
    await writeFile(join(user, "node.exe"), "unselected runtime fixture");
    const args = ["stage", "view", "literal & text", "$(not-a-command)"];
    const initial = await windowsNpmInvocation(args, [user, bundled]);
    assert.equal(initial.executable, process.execPath);
    assert.deepEqual(initial.argv, [cli(user), ...args]);
    await writeFile(
      join(user, "node_modules", "npm", "bin", "npm-prefix.js"),
      `console.log(${JSON.stringify(upgraded)})`,
    );
    const selected = await windowsNpmInvocation(args, [user, bundled]);
    assert.equal(selected.executable, process.execPath);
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

test("isMain honors boolean import.meta.main and falls back to realpathSync (including symlinks)", async () => {
  assert.equal(isMain({ url: "file:///nonexistent.ts", main: true }), true);
  assert.equal(isMain({ url: import.meta.url, main: false }), false);
  assert.equal(isMain({ url: "file:///nonexistent-entry.ts" }), false);

  const root = await mkdtemp(join(tmpdir(), "bot-api-ismain-"));
  const target = join(root, "entry.ts");
  const link = join(root, "entry-link.ts");
  const commandUrl = pathToFileURL(
    join(process.cwd(), "scripts", "command.ts"),
  ).href;
  try {
    await writeFile(
      target,
      `import { isMain } from ${JSON.stringify(commandUrl)};\nconsole.log(isMain({ url: import.meta.url }));\n`,
    );
    assert.equal(
      (await command(process.execPath, [target])).trim(),
      "true",
      "Direct execution should match via realpathSync fallback",
    );
    if (process.platform !== "win32") {
      await symlink(target, link);
      assert.equal(
        (await command(process.execPath, [link])).trim(),
        "true",
        "Symlinked execution should match via realpathSync fallback",
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mergeEnv and runCommand capture output, return non-zero codes, and handle unset/case-insensitive env keys", async () => {
  const merged = mergeEnv(
    { KEEP: "updated", REMOVE: undefined, ADDED: "yes" },
    { KEEP: "old", REMOVE: "gone", UNCHANGED: "same" },
    false,
  );
  assert.deepEqual(merged, {
    KEEP: "updated",
    REMOVE: undefined,
    UNCHANGED: "same",
    ADDED: "yes",
  });

  const winMerged = mergeEnv(
    { TELEGRAM_BOT_API_BINARY: undefined, Path: "C:\\bin" },
    { Telegram_Bot_Api_Binary: "C:\\fake.exe", PATH: "C:\\old", OTHER: "1" },
    true,
  );
  assert.equal("Telegram_Bot_Api_Binary" in winMerged, false);
  assert.equal(winMerged.TELEGRAM_BOT_API_BINARY, undefined);
  assert.equal("PATH" in winMerged, false);
  assert.equal(winMerged.Path, "C:\\bin");
  assert.equal(winMerged.OTHER, "1");

  const previous = process.env.BOT_API_COMMAND_TEST_REMOVE;
  process.env.BOT_API_COMMAND_TEST_REMOVE = "present";
  try {
    const result = await runCommand(
      process.execPath,
      [
        "-e",
        'console.log(JSON.stringify({ kept: process.env.BOT_API_COMMAND_TEST_KEEP, removed: "BOT_API_COMMAND_TEST_REMOVE" in process.env })); console.error("err-line"); process.exitCode = 7;',
      ],
      {
        env: {
          BOT_API_COMMAND_TEST_KEEP: "ok",
          BOT_API_COMMAND_TEST_REMOVE: undefined,
        },
      },
    );
    assert.equal(result.code, 7);
    assert.deepEqual(JSON.parse(result.stdout), {
      kept: "ok",
      removed: false,
    });
    assert.equal(result.stderr.trim(), "err-line");
  } finally {
    if (previous === undefined) delete process.env.BOT_API_COMMAND_TEST_REMOVE;
    else process.env.BOT_API_COMMAND_TEST_REMOVE = previous;
  }
});

test("command returns exact stdout on success, formats non-zero exit errors cleanly, and forwards cwd/env", async () => {
  const root = await mkdtemp(join(tmpdir(), "bot-api-command-test-"));
  const previous = process.env.BOT_API_COMMAND_UNSET_ME;
  process.env.BOT_API_COMMAND_UNSET_ME = "present";
  try {
    const exactStdout = await command(process.execPath, [
      "-e",
      'process.stdout.write("  leading\\nline two\\n"); console.error("diagnostic-only");',
    ]);
    assert.equal(exactStdout, "  leading\nline two\n");

    const stdout = await command(
      process.execPath,
      [
        "-e",
        'console.log(JSON.stringify({ cwd: process.cwd(), kept: process.env.BOT_API_COMMAND_KEEP, unset: "BOT_API_COMMAND_UNSET_ME" in process.env }));',
      ],
      {
        cwd: root,
        env: {
          BOT_API_COMMAND_KEEP: "yes",
          BOT_API_COMMAND_UNSET_ME: undefined,
        },
      },
    );
    const parsed = JSON.parse(stdout) as {
      cwd: string;
      kept: string;
      unset: boolean;
    };
    assert.equal(parsed.kept, "yes");
    assert.equal(parsed.unset, false);
    // macOS/Windows temp directories may resolve through symlinks or short names.
    assert.ok(parsed.cwd.toLowerCase().endsWith(basename(root).toLowerCase()));

    const prefix = `${process.execPath} -e failed (5)`;
    await assert.rejects(
      () =>
        command(process.execPath, [
          "-e",
          'console.log("out-line"); console.error("err-line"); process.exitCode = 5;',
        ]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, `${prefix}: out-line\nerr-line`);
        return true;
      },
    );

    await assert.rejects(
      () =>
        command(process.execPath, [
          "-e",
          'console.error("stderr-only"); process.exitCode = 5;',
        ]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, `${prefix}: stderr-only`);
        return true;
      },
    );

    await assert.rejects(
      () =>
        command(process.execPath, [
          "-e",
          'console.log("stdout-only"); process.exitCode = 5;',
        ]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, `${prefix}: stdout-only`);
        return true;
      },
    );

    await assert.rejects(
      () => command(process.execPath, ["-e", "process.exitCode = 5;"]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, prefix);
        return true;
      },
    );
  } finally {
    if (previous === undefined) delete process.env.BOT_API_COMMAND_UNSET_ME;
    else process.env.BOT_API_COMMAND_UNSET_ME = previous;
    await rm(root, { recursive: true, force: true });
  }
});
