import assert from "node:assert/strict";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import process from "node:process";
import { test } from "node:test";
import { httpSmoke } from "./http-smoke.ts";
import { closeServer } from "./test-helpers.ts";

function startJsonResponder(
  port: number | undefined,
  body: unknown,
): {
  server: Server;
  ready: () => Promise<void>;
} {
  const server = createServer((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  server.listen(port, "127.0.0.1");
  const listening = once(server, "listening").then(() => {});
  return { server, ready: () => listening };
}

test("httpSmoke fails on the first bad response, stops the server, and removes its temp dir", async () => {
  let launches = 0;
  let stopped = false;
  let directory: string | undefined;

  await assert.rejects(
    () =>
      httpSmoke((options) => {
        launches++;
        directory = options.dir;
        const { server, ready } = startJsonResponder(options.port, {
          wrong: "server",
        });
        return {
          pid: process.pid,
          ready,
          stop: async () => {
            await closeServer(server);
            stopped = true;
          },
        };
      }),
    /Not Found/,
  );

  assert.equal(launches, 1);
  assert.equal(stopped, true);
  assert.ok(directory);
  await assert.rejects(stat(directory), { code: "ENOENT" });

  // Cleanup also runs if spawning throws synchronously.
  let failedDir: string | undefined;
  await assert.rejects(
    () =>
      httpSmoke((options) => {
        failedDir = options.dir;
        throw new Error("spawn failed");
      }),
    /spawn failed/,
  );
  assert.ok(failedDir);
  await assert.rejects(stat(failedDir), { code: "ENOENT" });
});

test("httpSmoke rejects a competing listener that survives stop() even with the right response", async () => {
  let competing: Server | undefined;
  try {
    await assert.rejects(
      () =>
        httpSmoke((options) => {
          const started = startJsonResponder(options.port, {
            ok: false,
            error_code: 404,
            description: "Not Found",
          });
          competing = started.server;
          return {
            pid: undefined,
            ready: started.ready,
            stop: () => Promise.resolve(),
          };
        }),
      /Another process/,
    );
  } finally {
    if (competing) await closeServer(competing);
  }
});
