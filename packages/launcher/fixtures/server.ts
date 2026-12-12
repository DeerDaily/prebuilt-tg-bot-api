import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import process from "node:process";

const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--http-port") + 1]);
const termFileIndex = args.indexOf("--term-file");
const termFile = termFileIndex >= 0 ? args[termFileIndex + 1] : undefined;
if (args.includes("--exit-early")) process.exit(23);
if (args.includes("--never-listen")) {
  setInterval(() => {}, 1000);
} else {
  const server = createServer((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" });
    // Omit description to exercise the minimal two-field readiness contract.
    res.end(JSON.stringify({ ok: false, error_code: 404 }));
  });
  server.listen(port, "127.0.0.1");
  const shutdown = () => {
    server.close();
  };
  if (process.platform !== "win32") {
    let termCount = 0;
    process.on("SIGTERM", () => {
      termCount++;
      if (termFile) appendFileSync(termFile, "SIGTERM\n");
      if (args.includes("--report-term")) console.log("SIGTERM received");
      if (args.includes("--slow-term")) {
        if (termCount > 1) process.exit(99);
        setTimeout(() => {
          console.log("shutdown complete");
          shutdown();
        }, 100);
        return;
      }
      if (!args.includes("--ignore-term")) shutdown();
    });
  }
}
