import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { isMain } from "./command.ts";
import { RUNNER_BY_TARGET, TARGETS } from "./targets.ts";

type RecordObject = Record<string, unknown>;

function asRecord(value: unknown, label: string): RecordObject {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `${label}: expected a YAML mapping`,
  );
  return value as RecordObject;
}

function needsList(value: unknown, label: string): string[] {
  if (typeof value === "string") return [value];
  assert.ok(
    Array.isArray(value) && value.every((v) => typeof v === "string"),
    `${label}: expected a job name or list of job names`,
  );
  return value;
}

function assertMatrixJob(
  jobs: RecordObject,
  jobName: "build" | "smoke",
  source: string,
): void {
  const job = asRecord(jobs[jobName], `${source}: jobs.${jobName}`);
  const matrixRunnerExpr = `\${{ matrix.runner }}`;
  assert.equal(
    job["runs-on"],
    matrixRunnerExpr,
    `${source}: jobs.${jobName}.runs-on must bind to ${matrixRunnerExpr}`,
  );
  const matrix = asRecord(
    asRecord(job.strategy, `${source}: jobs.${jobName}.strategy`).matrix,
    `${source}: jobs.${jobName}.strategy.matrix`,
  );
  assert.deepEqual(
    Object.keys(matrix),
    ["include"],
    `${source}: jobs.${jobName}.strategy.matrix must declare only include`,
  );
  assert.ok(
    Array.isArray(matrix.include),
    `${source}: jobs.${jobName}.strategy.matrix.include must be a list`,
  );
  const sortRows = (
    rows: ReadonlyArray<{ target: unknown; runner: unknown }>,
  ) =>
    [...rows].sort((a, b) => String(a.target).localeCompare(String(b.target)));
  const actual = sortRows(
    matrix.include.map((entry, i) => {
      const row = asRecord(
        entry,
        `${source}: jobs.${jobName}.strategy.matrix.include[${i}]`,
      );
      return { target: row.target, runner: row.runner };
    }),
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
  const jobs = asRecord(
    asRecord(parse(yamlText, { uniqueKeys: true }), source).jobs,
    `${source}: jobs`,
  );
  assertMatrixJob(jobs, "build", source);

  const smoke = asRecord(jobs.smoke, `${source}: jobs.smoke`);
  assert.equal(smoke.uses, "./.github/workflows/smoke.yml");
  assert.ok(
    needsList(smoke.needs, `${source}: jobs.smoke.needs`).includes("build"),
    `${source}: jobs.smoke must depend on build`,
  );
  const stageNeeds = needsList(
    asRecord(jobs.stage, `${source}: jobs.stage`).needs,
    `${source}: jobs.stage.needs`,
  );
  assert.ok(
    stageNeeds.includes("build") && stageNeeds.includes("smoke"),
    `${source}: jobs.stage must depend on both build and smoke`,
  );
}

export function checkSmokeWorkflowYaml(
  yamlText: string,
  source = ".github/workflows/smoke.yml",
): void {
  const jobs = asRecord(
    asRecord(parse(yamlText, { uniqueKeys: true }), source).jobs,
    `${source}: jobs`,
  );
  assertMatrixJob(jobs, "smoke", source);
}

export async function checkWorkflowMatrices(root = "."): Promise<void> {
  const buildPath = ".github/workflows/build-binaries.yml";
  const smokePath = ".github/workflows/smoke.yml";
  checkBuildWorkflowYaml(
    await readFile(join(root, buildPath), "utf8"),
    buildPath,
  );
  checkSmokeWorkflowYaml(
    await readFile(join(root, smokePath), "utf8"),
    smokePath,
  );
}

if (isMain(import.meta)) {
  await checkWorkflowMatrices();
}
