import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { RUNNER_BY_TARGET, TARGETS } from "./targets.ts";

interface WorkflowStep {
  "continue-on-error"?: unknown;
}

interface MatrixJob {
  "runs-on"?: unknown;
  "continue-on-error"?: unknown;
  if?: unknown;
  steps?: WorkflowStep[];
  strategy?: { matrix?: Record<string, unknown> };
}

interface WorkflowDoc {
  jobs?: Record<
    string,
    MatrixJob & { uses?: unknown; needs?: string | string[] }
  >;
}

const sortRows = (rows: ReadonlyArray<{ target: unknown; runner: unknown }>) =>
  [...rows].sort((a, b) => String(a.target).localeCompare(String(b.target)));

const needsOf = (value: string | string[] | undefined): string[] =>
  typeof value === "string" ? [value] : Array.isArray(value) ? value : [];

function assertNoFailureSuppression(value: unknown, label: string): void {
  assert.ok(
    value === undefined || value === false,
    `${label} must not suppress failures with continue-on-error (${JSON.stringify(value)})`,
  );
}

function assertMatrixJob(
  doc: WorkflowDoc,
  jobName: "build" | "smoke",
  source: string,
): void {
  const job = doc.jobs?.[jobName];
  assert.ok(job, `${source}: missing jobs.${jobName}`);
  const matrixRunnerExpr = `\${{ matrix.runner }}`;
  assert.equal(
    job["runs-on"],
    matrixRunnerExpr,
    `${source}: jobs.${jobName}.runs-on must bind to ${matrixRunnerExpr}`,
  );
  assertNoFailureSuppression(
    job["continue-on-error"],
    `${source}: jobs.${jobName}`,
  );
  for (const [i, step] of (job.steps ?? []).entries()) {
    assertNoFailureSuppression(
      step["continue-on-error"],
      `${source}: jobs.${jobName}.steps[${i}]`,
    );
  }
  const matrix = job.strategy?.matrix;
  assert.deepEqual(
    Object.keys(matrix ?? {}),
    ["include"],
    `${source}: jobs.${jobName}.strategy.matrix must declare only include`,
  );
  const include = matrix?.include;
  assert.ok(
    Array.isArray(include),
    `${source}: jobs.${jobName}.strategy.matrix.include must be a list`,
  );
  const actual = sortRows(
    include.map((row) => ({
      target: (row as Record<string, unknown>)?.target,
      runner: (row as Record<string, unknown>)?.runner,
    })),
  );
  const expected = sortRows(
    TARGETS.map((target) => ({
      target: target.id,
      runner: RUNNER_BY_TARGET[target.id][jobName],
    })),
  );
  assert.deepEqual(
    actual,
    expected,
    `${source}: jobs.${jobName} matrix rows must match RUNNER_BY_TARGET in scripts/targets.ts`,
  );
}

export function checkBuildWorkflowYaml(
  yamlText: string,
  source = ".github/workflows/build-binaries.yml",
): void {
  const doc = parse(yamlText, { uniqueKeys: true }) as WorkflowDoc;
  assertMatrixJob(doc, "build", source);
  const smoke = doc.jobs?.smoke;
  assert.equal(smoke?.uses, "./.github/workflows/smoke.yml");
  assertNoFailureSuppression(
    smoke?.["continue-on-error"],
    `${source}: jobs.smoke`,
  );
  assert.ok(
    needsOf(smoke?.needs).includes("build"),
    `${source}: jobs.smoke must depend on build`,
  );
  const stage = doc.jobs?.stage;
  const stageNeeds = needsOf(stage?.needs);
  assert.ok(
    stageNeeds.includes("build") && stageNeeds.includes("smoke"),
    `${source}: jobs.stage must depend on both build and smoke`,
  );
  if (typeof stage?.if === "string") {
    assert.ok(
      !/\b(?:always|failure)\s*\(/i.test(stage.if),
      `${source}: jobs.stage.if must not bypass build/smoke success (${stage.if})`,
    );
  }
}

export function checkSmokeWorkflowYaml(
  yamlText: string,
  source = ".github/workflows/smoke.yml",
): void {
  assertMatrixJob(
    parse(yamlText, { uniqueKeys: true }) as WorkflowDoc,
    "smoke",
    source,
  );
}

export function checkActionlintConfigYaml(
  yamlText: string,
  source = ".github/actionlint.yaml",
): void {
  const doc = parse(yamlText, { uniqueKeys: true }) as {
    "self-hosted-runner"?: { labels?: unknown };
  };
  const labels = doc["self-hosted-runner"]?.labels;
  assert.ok(
    Array.isArray(labels),
    `${source}: expected self-hosted-runner.labels list`,
  );
  const expected = [
    ...new Set(
      Object.values(RUNNER_BY_TARGET)
        .flatMap(({ build, smoke }) => [build, smoke])
        .filter((runner) => runner.startsWith("blacksmith-")),
    ),
  ].sort();
  assert.deepEqual(
    labels.filter((label) => !label.startsWith("groundbox-")).sort(),
    expected,
    `${source}: self-hosted-runner.labels must match blacksmith-* runners in scripts/targets.ts`,
  );
}

export async function checkWorkflowMatrices(root = "."): Promise<void> {
  const buildPath = ".github/workflows/build-binaries.yml";
  const smokePath = ".github/workflows/smoke.yml";
  const actionlintPath = ".github/actionlint.yaml";
  checkBuildWorkflowYaml(
    await readFile(join(root, buildPath), "utf8"),
    buildPath,
  );
  checkSmokeWorkflowYaml(
    await readFile(join(root, smokePath), "utf8"),
    smokePath,
  );
  checkActionlintConfigYaml(
    await readFile(join(root, actionlintPath), "utf8"),
    actionlintPath,
  );
}
