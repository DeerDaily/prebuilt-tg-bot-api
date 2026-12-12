import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotApiOptions, BotApiServer } from "../packages/launcher/mod.ts";
import { listening, unusedPort } from "./test-helpers.ts";

export type BotApiLauncher = (options: BotApiOptions) => BotApiServer;

/** Exercise HTTP readiness, expected Bot API response, and listener release on one fresh port. */
export async function httpSmoke(launch: BotApiLauncher): Promise<void> {
  const port = await unusedPort();
  const dir = await mkdtemp(join(tmpdir(), "bot-api-http-smoke-"));
  let server: BotApiServer | undefined;
  try {
    server = launch({
      apiId: 1,
      apiHash: "0".repeat(32),
      port,
      local: true,
      dir,
    });
    await server.ready();
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 404);
    // The pinned upstream HttpConnection returns this JSON for a non-/bot path.
    assert.deepEqual(await response.json(), {
      ok: false,
      error_code: 404,
      description: "Not Found",
    });
    await server.stop();
    server = undefined;
    assert.equal(
      await listening(port),
      false,
      "Another process still owns the smoke-test port",
    );
    console.log(
      "HTTP server returned the expected Bot API response and released its listener",
    );
  } finally {
    try {
      await server?.stop();
    } finally {
      // A just-terminated Windows process can briefly keep its files locked.
      await rm(dir, { recursive: true, force: true }).catch((error) =>
        console.warn(`Could not remove ${dir}: ${error}`),
      );
    }
  }
}
