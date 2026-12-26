import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import process from "node:process";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { runCommand } from "./command.ts";
import { assertHostTarget, TARGETS } from "./targets.ts";

const BUILD_WORKFLOW_PATH = ".github/workflows/build-binaries.yml";
const MAIN_BRANCH_CONDITION = "github.ref == 'refs/heads/main'";
const MATRIX_TARGET_EXPR = `\${{ matrix.target }}`;

interface WorkflowStep {
  "continue-on-error"?: unknown;
  env?: Record<string, unknown>;
  if?: unknown;
  run?: unknown;
}

interface WorkflowJob {
  "runs-on"?: unknown;
  "continue-on-error"?: unknown;
  env?: Record<string, unknown>;
  if?: unknown;
  needs?: string | string[];
  steps?: WorkflowStep[];
  strategy?: { matrix?: Record<string, unknown> };
}

interface WorkflowDoc {
  jobs?: Record<string, WorkflowJob>;
}

interface MatrixRow {
  target: string;
  build_runner: string;
  smoke_runner: string;
}

const needsOf = (value: string | string[] | undefined): string[] =>
  typeof value === "string" ? [value] : Array.isArray(value) ? value : [];

function assertNonEmptyString(value: unknown, label: string): string {
  assert.ok(
    typeof value === "string" && value.trim().length > 0,
    `${label} must be a non-empty string`,
  );
  return value;
}

function assertNoFailureSuppression(value: unknown, label: string): void {
  assert.ok(
    value === undefined || value === false,
    `${label} must not suppress failures with continue-on-error (${JSON.stringify(value)})`,
  );
}

function assertJobNoFailureSuppression(job: WorkflowJob, label: string): void {
  assertNoFailureSuppression(job["continue-on-error"], label);
  for (const [i, step] of (job.steps ?? []).entries()) {
    assertNoFailureSuppression(
      step["continue-on-error"],
      `${label}.steps[${i}]`,
    );
  }
}

function assertMatrixJob(
  job: WorkflowJob,
  runnerKey: "build_runner" | "smoke_runner",
  label: string,
): MatrixRow[] {
  const expectedRunnerExpr = `\${{ matrix.${runnerKey} }}`;
  assert.equal(
    job["runs-on"],
    expectedRunnerExpr,
    `${label}.runs-on must bind to ${expectedRunnerExpr}`,
  );
  const matrix = job.strategy?.matrix;
  assert.deepEqual(
    Object.keys(matrix ?? {}),
    ["include"],
    `${label}.strategy.matrix must declare only include`,
  );
  const include = matrix?.include;
  assert.ok(
    Array.isArray(include),
    `${label}.strategy.matrix.include must be a list`,
  );

  const rows: MatrixRow[] = include.map((entry, i) => {
    assert.ok(
      typeof entry === "object" && entry !== null && !Array.isArray(entry),
      `${label}.strategy.matrix.include[${i}] must be a mapping`,
    );
    const record = entry as Record<string, unknown>;
    return {
      target: assertNonEmptyString(
        record.target,
        `${label}.strategy.matrix.include[${i}].target`,
      ),
      build_runner: assertNonEmptyString(
        record.build_runner,
        `${label}.strategy.matrix.include[${i}].build_runner`,
      ),
      smoke_runner: assertNonEmptyString(
        record.smoke_runner,
        `${label}.strategy.matrix.include[${i}].smoke_runner`,
      ),
    };
  });

  const sortedRows = [...rows].sort((a, b) => a.target.localeCompare(b.target));
  const actualTargets = sortedRows.map((row) => row.target);
  const expectedTargets = TARGETS.map((target) => target.id).sort();
  assert.deepEqual(
    actualTargets,
    expectedTargets,
    `${label} matrix targets must match TARGETS in packages/launcher/src/targets.ts`,
  );
  return sortedRows;
}

function assertBuildWorkflowYaml(
  yamlText: string,
  source = BUILD_WORKFLOW_PATH,
): void {
  const doc = parse(yamlText, { uniqueKeys: true }) as WorkflowDoc;
  const build = doc.jobs?.build;
  const smoke = doc.jobs?.smoke;
  const stage = doc.jobs?.stage;
  assert.ok(build, `${source}: missing jobs.build`);
  assert.ok(smoke, `${source}: missing jobs.smoke`);
  assert.ok(stage, `${source}: missing jobs.stage`);

  assert.equal(
    build.if,
    MAIN_BRANCH_CONDITION,
    `${source}: jobs.build.if must enforce main-branch release policy (${MAIN_BRANCH_CONDITION})`,
  );
  assertJobNoFailureSuppression(build, `${source}: jobs.build`);
  const buildRows = assertMatrixJob(
    build,
    "build_runner",
    `${source}: jobs.build`,
  );
  const hostCheckStep = (build.steps ?? []).find(
    (step) =>
      step.if === undefined &&
      typeof step.run === "string" &&
      /\bassertHostTarget\s*\(/.test(step.run) &&
      (step.env?.BOT_API_TARGET ?? build.env?.BOT_API_TARGET) ===
        MATRIX_TARGET_EXPR,
  );
  assert.ok(
    hostCheckStep,
    `${source}: jobs.build must run an unconditional assertHostTarget() step bound to BOT_API_TARGET=${MATRIX_TARGET_EXPR}`,
  );

  assert.equal(
    smoke.if,
    undefined,
    `${source}: jobs.smoke must not declare a job-level if condition`,
  );
  assert.ok(
    needsOf(smoke.needs).includes("build"),
    `${source}: jobs.smoke must depend on build`,
  );
  assertJobNoFailureSuppression(smoke, `${source}: jobs.smoke`);
  const smokeRows = assertMatrixJob(
    smoke,
    "smoke_runner",
    `${source}: jobs.smoke`,
  );
  assert.equal(
    smoke.env?.BOT_API_TARGET,
    MATRIX_TARGET_EXPR,
    `${source}: jobs.smoke.env.BOT_API_TARGET must bind to ${MATRIX_TARGET_EXPR}`,
  );

  assert.deepEqual(
    smokeRows,
    buildRows,
    `${source}: jobs.smoke and jobs.build must share the same target/runner matrix`,
  );

  assert.equal(
    stage.if,
    MAIN_BRANCH_CONDITION,
    `${source}: jobs.stage.if must enforce main-branch release policy (${MAIN_BRANCH_CONDITION})`,
  );
  const stageNeeds = needsOf(stage.needs);
  assert.ok(
    stageNeeds.includes("build") && stageNeeds.includes("smoke"),
    `${source}: jobs.stage must depend on both build and smoke`,
  );
  assertJobNoFailureSuppression(stage, `${source}: jobs.stage`);
}

function jobOf(
  doc: WorkflowDoc,
  jobName: "build" | "smoke" | "stage",
): WorkflowJob {
  const job = doc.jobs?.[jobName];
  assert.ok(job, `missing jobs.${jobName}`);
  return job;
}

function includeRows(
  doc: WorkflowDoc,
  jobName: "build" | "smoke",
): MatrixRow[] {
  const include = jobOf(doc, jobName).strategy?.matrix?.include;
  assert.ok(Array.isArray(include), `missing jobs.${jobName} matrix include`);
  return include as MatrixRow[];
}

async function readBuildWorkflowDoc(): Promise<WorkflowDoc> {
  return parse(await readFile(BUILD_WORKFLOW_PATH, "utf8"), {
    uniqueKeys: true,
  }) as WorkflowDoc;
}

test("build-binaries.yml satisfies target coverage and release gate policy", async () => {
  assertBuildWorkflowYaml(await readFile(BUILD_WORKFLOW_PATH, "utf8"));
});

test("workflow checker accepts reordered rows and catches target, runner, and matrix mistakes", async () => {
  const base = await readBuildWorkflowDoc();

  // Reordering rows still passes (even when build and smoke are ordered differently).
  const reordered = structuredClone(base);
  const reorderedSmokeJob = jobOf(reordered, "smoke");
  assert.ok(reorderedSmokeJob.strategy?.matrix);
  reorderedSmokeJob.strategy.matrix = structuredClone(
    reorderedSmokeJob.strategy.matrix,
  );
  includeRows(reordered, "smoke").reverse();
  assertBuildWorkflowYaml(stringify(reordered));

  // Missing target.
  const missingTarget = structuredClone(base);
  includeRows(missingTarget, "build").pop();
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(missingTarget)),
    /TARGETS/,
  );

  // Extra unknown target.
  const extraTarget = structuredClone(base);
  includeRows(extraTarget, "build").push({
    target: "freebsd-x64",
    build_runner: "ubuntu-24.04",
    smoke_runner: "ubuntu-24.04",
  });
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(extraTarget)),
    /TARGETS/,
  );

  // Duplicate target.
  const duplicateTarget = structuredClone(base);
  const dupInclude = includeRows(duplicateTarget, "build");
  const firstDup = dupInclude[0];
  assert.ok(firstDup);
  dupInclude.push({ ...firstDup });
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(duplicateTarget)),
    /TARGETS/,
  );

  // Blank runner value.
  const blankRunner = structuredClone(base);
  const firstBlank = includeRows(blankRunner, "build")[0];
  assert.ok(firstBlank);
  firstBlank.smoke_runner = "   ";
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(blankRunner)),
    /non-empty string/,
  );

  // Extra matrix dimension key.
  const extraDimension = structuredClone(base);
  const extraMatrix = jobOf(extraDimension, "build").strategy?.matrix;
  assert.ok(extraMatrix);
  extraMatrix.exclude = [];
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(extraDimension)),
    /only include/,
  );

  // Hardcoded runs-on instead of matrix runner binding.
  const hardcodedBuildRunner = structuredClone(base);
  jobOf(hardcodedBuildRunner, "build")["runs-on"] = "ubuntu-24.04";
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(hardcodedBuildRunner)),
    /matrix\.build_runner/,
  );

  const hardcodedSmokeRunner = structuredClone(base);
  jobOf(hardcodedSmokeRunner, "smoke")["runs-on"] = "ubuntu-24.04";
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(hardcodedSmokeRunner)),
    /matrix\.smoke_runner/,
  );

  // Smoke matrix diverges from build matrix when no longer shared.
  const divergentSmoke = structuredClone(base);
  const divergentSmokeJob = jobOf(divergentSmoke, "smoke");
  assert.ok(divergentSmokeJob.strategy?.matrix);
  divergentSmokeJob.strategy.matrix = structuredClone(
    divergentSmokeJob.strategy.matrix,
  );
  const firstSmoke = includeRows(divergentSmoke, "smoke")[0];
  assert.ok(firstSmoke);
  firstSmoke.smoke_runner += "-different";
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(divergentSmoke)),
    /share the same target\/runner matrix/,
  );
});

test("workflow checker enforces host-target wiring, release dependencies, job conditions, and failure suppression", async () => {
  const base = await readBuildWorkflowDoc();

  // Missing build host-target validation step.
  const missingBuildHostCheck = structuredClone(base);
  const buildSteps = jobOf(missingBuildHostCheck, "build").steps;
  assert.ok(buildSteps);
  jobOf(missingBuildHostCheck, "build").steps = buildSteps.filter(
    (step) =>
      !(
        typeof step.run === "string" && /\bassertHostTarget\s*\(/.test(step.run)
      ),
  );
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(missingBuildHostCheck)),
    /assertHostTarget/,
  );

  // Broken BOT_API_TARGET binding on build host-target step.
  const brokenBuildTargetBinding = structuredClone(base);
  const hostStep = (jobOf(brokenBuildTargetBinding, "build").steps ?? []).find(
    (step) =>
      typeof step.run === "string" && /\bassertHostTarget\s*\(/.test(step.run),
  );
  assert.ok(hostStep);
  hostStep.env ??= {};
  hostStep.env.BOT_API_TARGET = "linux-x64";
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(brokenBuildTargetBinding)),
    /BOT_API_TARGET/,
  );

  // Missing or broken BOT_API_TARGET binding on smoke job.
  const missingSmokeTargetBinding = structuredClone(base);
  delete jobOf(missingSmokeTargetBinding, "smoke").env;
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(missingSmokeTargetBinding)),
    /BOT_API_TARGET/,
  );

  // Dropped smoke dependency on stage.
  const droppedSmokeNeed = structuredClone(base);
  jobOf(droppedSmokeNeed, "stage").needs = ["build"];
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(droppedSmokeNeed)),
    /both build and smoke/,
  );

  // Dropped build dependency on smoke.
  const droppedBuildNeed = structuredClone(base);
  jobOf(droppedBuildNeed, "smoke").needs = [];
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(droppedBuildNeed)),
    /must depend on build/,
  );

  // Unsafe or missing stage.if expressions (including ones a naive regex misses).
  for (const badCondition of [
    "always()",
    `\${{ !cancelled() }}`,
    "success() || github.ref == 'refs/heads/main'",
    undefined,
  ]) {
    const mutated = structuredClone(base);
    const stage = jobOf(mutated, "stage");
    if (badCondition === undefined) {
      delete stage.if;
    } else {
      stage.if = badCondition;
    }
    assert.throws(
      () => assertBuildWorkflowYaml(stringify(mutated)),
      /jobs\.stage\.if/,
    );
  }

  // Missing build.if.
  const missingBuildIf = structuredClone(base);
  delete jobOf(missingBuildIf, "build").if;
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(missingBuildIf)),
    /jobs\.build\.if/,
  );

  // Unexpected job-level smoke.if.
  const addedSmokeIf = structuredClone(base);
  jobOf(addedSmokeIf, "smoke").if = "always()";
  assert.throws(
    () => assertBuildWorkflowYaml(stringify(addedSmokeIf)),
    /jobs\.smoke must not declare/,
  );

  // Job-level and step-level failure suppression on build, smoke, and stage.
  for (const jobName of ["build", "smoke", "stage"] as const) {
    const suppressedJob = structuredClone(base);
    jobOf(suppressedJob, jobName)["continue-on-error"] = `\${{ true }}`;
    assert.throws(
      () => assertBuildWorkflowYaml(stringify(suppressedJob)),
      /continue-on-error/,
    );

    const suppressedStep = structuredClone(base);
    const step = jobOf(suppressedStep, jobName).steps?.[0];
    assert.ok(step);
    step["continue-on-error"] = true;
    assert.throws(
      () => assertBuildWorkflowYaml(stringify(suppressedStep)),
      /continue-on-error/,
    );
  }
});

test("assertHostTarget validates matching, mismatching, missing, and unsupported hosts", () => {
  assert.throws(() => assertHostTarget(""), /BOT_API_TARGET must be set/);

  const previous = process.env.BOT_API_TARGET;
  try {
    delete process.env.BOT_API_TARGET;
    assert.throws(() => assertHostTarget(), /BOT_API_TARGET must be set/);

    const host = TARGETS.find(
      (target) => target.os === process.platform && target.cpu === process.arch,
    );
    if (!host) {
      assert.throws(
        () => assertHostTarget(TARGETS[0].id),
        /Unsupported Telegram Bot API target/,
      );
      return;
    }

    assert.deepEqual(assertHostTarget(host.id), host);
    process.env.BOT_API_TARGET = host.id;
    assert.deepEqual(assertHostTarget(), host);

    const other = TARGETS.find((target) => target.id !== host.id);
    assert.ok(other);
    assert.throws(
      () => assertHostTarget(other.id),
      new RegExp(
        `Host ${host.id} does not match BOT_API_TARGET=${other.id}.*build-binaries\\.yml`,
      ),
    );
  } finally {
    if (previous === undefined) {
      delete process.env.BOT_API_TARGET;
    } else {
      process.env.BOT_API_TARGET = previous;
    }
  }
});

test("launcher verification accepts new and manually dispatched release tags but rejects moved tags", {
  skip: process.platform === "win32",
}, async () => {
  const workflow = parse(
    await readFile(".github/workflows/publish-launcher.yml", "utf8"),
  );
  assert.deepEqual(workflow.on.push.tags, [
    "v[0-9]+.[0-9]+.[0-9]+",
    "v[0-9]+.[0-9]+.[0-9]+-build.[0-9]+",
  ]);
  const verify = workflow.jobs.verify;
  assert.equal(
    verify.if,
    "github.event_name == 'workflow_dispatch' || !github.event.deleted",
  );
  const step = verify.steps[0];
  assert.equal(step.env.TAG_CREATED, `\${{ github.event.created }}`);
  // Exercise the workflow's shell guard with a successful, offline CI lookup.
  const script = `gh() { echo lookup >&2; echo success; }
${step.run}`;
  for (const tag of ["v0.1.0", "v0.1.0-build.1"]) {
    const check = (event: string, created: string) =>
      runCommand("bash", ["-e", "-c", script], {
        env: {
          GITHUB_REF: `refs/tags/${tag}`,
          GITHUB_EVENT_NAME: event,
          TAG_CREATED: created,
          DRY_RUN: "false",
        },
      });
    for (const result of [
      await check("push", "true"),
      await check("workflow_dispatch", ""),
    ]) {
      assert.equal(result.code, 0, result.stdout);
      assert.equal(result.stderr.trim(), "lookup");
    }
    const moved = await check("push", "false");
    assert.notEqual(moved.code, 0);
    assert.match(moved.stdout, /Moving a release tag/);
    assert.equal(moved.stderr, "");
  }
});
