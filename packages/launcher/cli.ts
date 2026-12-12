#!/usr/bin/env node
/** Passthrough command-line entrypoint. For the API, import @deerdaily/bot-api. @module */
import { realpathSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { spawnServer } from "./src/process.ts";

function isMain(): boolean {
  const main = (import.meta as { main?: unknown }).main;
  if (typeof main === "boolean") return main;
  // Fallback for Node versions without import.meta.main; npm's shim links here.
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

// Importing this module must not start a server.
if (isMain()) {
  try {
    process.exitCode = await spawnServer(process.argv.slice(2), {
      forwardSignals: true,
    }).exited;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
