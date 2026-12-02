import { createServer } from "node:http";
import process from "node:process";

const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--http-port") + 1]);
if (args.includes("--exit-early")) process.exit(23);
if (args.includes("--never-listen")) {
  setInterval(() => {}, 1000);
} else {
  const server = createServer((_req, res) => {
    res.end("mock");
  });
  server.listen(port, "127.0.0.1");
  const shutdown = () => {
    server.close();
    server.closeAllConnections();
  };
  if (process.platform !== "win32") {
    let termCount = 0;
    process.on("SIGTERM", () => {
      termCount++;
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
