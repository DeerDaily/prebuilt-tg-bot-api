import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import type { BotApiOptions, BotApiServer } from "../packages/launcher/mod.ts";
import { isMain } from "./command.ts";
import { listening, unusedPort } from "./test-helpers.ts";

export type BotApiLauncher = (options: BotApiOptions) => BotApiServer;

/** Injectable only to exercise CI smoke failures with JavaScript fixtures. */
export async function httpSmokeAttempt(launch: BotApiLauncher): Promise<void> {
  // The native server cannot inherit a reserved socket, so validate the response
  // and listener ownership, and let the caller retry a port collision.
  const port = await unusedPort();
  const dir = await mkdtemp(join(tmpdir(), "bot-api-http-smoke-"));
  let server: BotApiServer | undefined;
  try {
    const apiId = process.env.TELEGRAM_API_ID;
    const apiHash = process.env.TELEGRAM_API_HASH;
    const credentialed = !!apiId && !!apiHash;
    server = launch({
      apiId: credentialed ? apiId : 1,
      apiHash: credentialed ? apiHash : "0".repeat(32),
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
    if (credentialed) {
      const result = await fetch(
        `http://127.0.0.1:${port}/bot000:placeholder/getMe`,
        { signal: AbortSignal.timeout(10_000) },
      );
      const body = (await result.json()) as {
        ok: boolean;
        error_code: number;
      };
      assert.equal(body.ok, false);
      assert.equal(body.error_code, result.status);
      console.log(`Credentialed getMe responded: ${result.status}`);
    }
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

export async function httpSmoke(launch: BotApiLauncher): Promise<void> {
  const errors: unknown[] = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await httpSmokeAttempt(launch);
      return;
    } catch (error) {
      errors.push(error);
      if (attempt === 3) {
        throw new AggregateError(
          errors,
          "HTTP smoke failed after three fresh ports",
        );
      }
      console.warn(
        `HTTP smoke attempt ${attempt} failed; retrying with a fresh port: ${error}`,
      );
    }
  }
}

if (isMain(import.meta)) {
  const { startBotApiServer } = await import("../packages/launcher/mod.ts");
  await httpSmoke(startBotApiServer);
}
