import assert from "node:assert/strict";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import process from "node:process";
import { test } from "node:test";
import { httpSmoke, httpSmokeAttempt } from "./http-smoke.ts";
import { closeServer } from "./test-helpers.ts";

test("HTTP smoke removes its temporary directory when spawning fails", async () => {
  let directory: string | undefined;
  await assert.rejects(
    () =>
      httpSmokeAttempt((options) => {
        directory = options.dir;
        throw new Error("spawn failed");
      }),
    /spawn failed/,
  );
  assert.ok(directory);
  await assert.rejects(stat(directory), { code: "ENOENT" });
});

test("HTTP smoke rejects an unrelated HTTP response and shuts down the fixture", async () => {
  let stopped = false;
  await assert.rejects(
    () =>
      httpSmokeAttempt((options) => {
        const server = createServer((_req, res) => {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ wrong: "server" }));
        });
        server.listen(options.port, "127.0.0.1");
        const listening = once(server, "listening").then(() => {});
        return {
          pid: process.pid,
          ready: () => listening,
          stop: async () => {
            await closeServer(server);
            stopped = true;
          },
        };
      }),
    {
      name: "AssertionError",
      actual: { wrong: "server" },
      expected: { ok: false, error_code: 404, description: "Not Found" },
    },
  );
  assert.ok(stopped);
});

test("HTTP smoke rejects a competing listener even with the right response", async () => {
  let competing: Server | undefined;
  try {
    await assert.rejects(
      () =>
        httpSmokeAttempt((options) => {
          competing = createServer((_req, res) => {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                ok: false,
                error_code: 404,
                description: "Not Found",
              }),
            );
          });
          competing.listen(options.port, "127.0.0.1");
          const listening = once(competing, "listening").then(() => {});
          return {
            pid: undefined,
            ready: () => listening,
            stop: () => Promise.resolve(),
          };
        }),
      /Another process/,
    );
  } finally {
    if (competing) await closeServer(competing);
  }
});

test("httpSmoke retries transient failures and throws AggregateError after three failed attempts", async () => {
  let failingAttempts = 0;
  await assert.rejects(
    () =>
      httpSmoke(() => {
        failingAttempts++;
        throw new Error(`boom-${failingAttempts}`);
      }),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /three fresh ports/);
      assert.equal(error.errors.length, 3);
      assert.deepEqual(
        error.errors.map((entry: unknown) =>
          entry instanceof Error ? entry.message : String(entry),
        ),
        ["boom-1", "boom-2", "boom-3"],
      );
      return true;
    },
  );
  assert.equal(failingAttempts, 3);

  let recoveryAttempts = 0;
  let stopped = false;
  await httpSmoke((options) => {
    recoveryAttempts++;
    if (recoveryAttempts === 1) {
      throw new Error("transient port collision");
    }
    const server = createServer((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: false,
          error_code: 404,
          description: "Not Found",
        }),
      );
    });
    server.listen(options.port, "127.0.0.1");
    const listening = once(server, "listening").then(() => {});
    return {
      pid: process.pid,
      ready: () => listening,
      stop: async () => {
        await closeServer(server);
        stopped = true;
      },
    };
  });
  assert.equal(recoveryAttempts, 2);
  assert.equal(stopped, true);
});
