import assert from "node:assert/strict";
import { test } from "node:test";
import { nativeJob } from "./verify-reuse.ts";

test("native reuse rejects workflow defaults that can change build execution", () => {
  const workflow =
    "name: Build\njobs:\n  build:\n    if: inputs.native_run_id == ''\n    runs-on: ubuntu-24.04\n    steps: []\n  smoke:\n    runs-on: other-runner\n    steps: []\n";
  assert.equal(nativeJob(workflow), "    runs-on: ubuntu-24.04\n    steps: []");
  for (
    const globals of [
      "env:\n  CFLAGS: changed\n",
      "defaults:\n  run:\n    shell: pwsh\n",
      "defaults:\n  run:\n    working-directory: other\n",
    ]
  ) assert.throws(() => nativeJob(globals + workflow), /environment\/defaults/);
});
