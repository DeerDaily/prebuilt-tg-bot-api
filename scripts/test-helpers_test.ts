import assert from "node:assert/strict";
import process from "node:process";
import { test } from "node:test";
import {
  killProcessGroupQuietly,
  killQuietly,
  parseReadyPid,
} from "./test-helpers.ts";

test("parseReadyPid accepts only positive integer ready lines", () => {
  assert.equal(parseReadyPid("ready 4242"), 4242);
  for (const invalid of [
    "",
    "ready ",
    "ready 0",
    "ready -1",
    "ready 12.5",
    "ready 0123",
    "ready 99999999999999999999",
    "started 4242",
  ]) {
    assert.throws(() => parseReadyPid(invalid));
  }
});

test("killQuietly and killProcessGroupQuietly ignore invalid or special PIDs", (t) => {
  const calls: Array<{
    pid: number;
    signal: NodeJS.Signals | number | undefined;
  }> = [];
  t.mock.method(
    process,
    "kill",
    (pid: number, signal?: NodeJS.Signals | number) => {
      calls.push({ pid, signal });
      return true;
    },
  );
  try {
    for (const invalid of [
      undefined,
      0,
      -1,
      -42,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      killQuietly(invalid);
      killProcessGroupQuietly(invalid);
    }
    killProcessGroupQuietly(1);
    assert.deepEqual(calls, []);

    killQuietly(4242, "SIGTERM");
    killProcessGroupQuietly(4242, "SIGKILL");
    assert.deepEqual(calls, [
      { pid: 4242, signal: "SIGTERM" },
      { pid: -4242, signal: "SIGKILL" },
    ]);
  } finally {
    t.mock.restoreAll();
  }
});
