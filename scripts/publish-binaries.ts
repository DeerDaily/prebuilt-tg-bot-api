// Compatibility entrypoint: npm publication is now staging-only.
import process from "node:process";
import { command } from "./command.ts";

console.log(
  await command(process.execPath, [
    "scripts/release-ci.ts",
    "stage",
  ]),
);
