import assert from "node:assert/strict";
import process from "node:process";
import { command } from "./command.ts";
import { numericId, repository, validateRun } from "./release.ts";

assert.equal(process.env.GITHUB_REPOSITORY, repository);
const id = numericId(process.argv[2]);
const run = JSON.parse(
  await command("gh", ["api", `repos/${repository}/actions/runs/${id}`]),
);
validateRun(run, "build-binaries.yml", process.env.GITHUB_SHA!);
console.log(`Validated successful build ${id} at ${run.head_sha}`);
