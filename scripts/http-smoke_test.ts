import assert from "node:assert/strict";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import process from "node:process";
import { test } from "node:test";
import { httpSmokeAttempt } from "./http-smoke.ts";

function closeServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  server.closeAllConnections();
  return closed;
}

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
