// An application embedding the API. With "exit", it exits right after readiness.
import process from "node:process";
import { fileURLToPath } from "node:url";
import { createServer } from "../src/api.ts";
import { spawnServer } from "../src/process.ts";

const [port, mode] = process.argv.slice(2);
const fixture = fileURLToPath(new URL("./server.ts", import.meta.url));
const server = createServer(
  {
    apiId: 1,
    apiHash: "test",
    port: Number(port),
    args: ["--report-term", ...(mode === "stop-exit" ? ["--slow-term"] : [])],
  },
  (flags, stopTimeoutMs) => spawnServer([fixture, ...flags], { stopTimeoutMs }),
);
await server.ready();
console.log(JSON.stringify({ pid: server.pid }));
if (mode === "exit") process.exit(0);
if (mode === "stop-exit") {
  void server.stop();
  process.exit(0);
}
setInterval(() => {}, 1000);
