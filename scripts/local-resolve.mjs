import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const metaUrl = pathToFileURL(
  resolve(root, "packages/binaries/meta/index.js"),
).href;

// Map the unpublished launcher dependency to the checked-in meta-package for
// local development and tests without downloading packages from npm.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@deerdaily/bot-api-binaries") {
      return { url: metaUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
