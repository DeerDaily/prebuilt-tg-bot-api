// Mimics upstream: the first quit signal starts a graceful shutdown, while a
// second one exits immediately without closing cleanly.
import process from "node:process";

let quits = 0;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (++quits > 1) {
      console.log("forced exit");
      process.exit(99);
    }
    console.log(`graceful ${signal}`);
    setTimeout(() => process.exit(0), 200);
  });
}
console.log(`ready ${process.pid}`);
setInterval(() => {}, 1000);
