import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { isMain } from "./command.ts";
import { TARGETS } from "./targets.ts";

type RecordObject = Record<string, unknown>;

function asRecord(value: unknown, label: string): RecordObject {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `${label}: expected a YAML mapping`,
  );
  return value as RecordObject;
}

function asLiteralString(value: unknown, label: string): string {
  assert.ok(
    typeof value === "string" &&
      value.length > 0 &&
      !value.includes("${{") &&
      !value.includes("}}"),
    `${label}: expected a literal non-empty string`,
  );
  return value;
}

function needsList(value: unknown, label: string): string[] {
  if (typeof value === "string") return [value];
  assert.ok(
    Array.isArray(value) && value.every((v) => typeof v === "string"),
    `${label}: expected a job name or list of job names`,
  );
  return value;
}

function parseWorkflow(yamlText: string, source: string): RecordObject {
  return asRecord(parse(yamlText, { uniqueKeys: true }), source);
}

function assertMatrixJob(
  jobs: RecordObject,
  jobName: string,
  source: string,
): void {
  const job = asRecord(jobs[jobName], `${source}: jobs.${jobName}`);
  const matrixRunnerExpr = `\${{ matrix.runner }}`;
  assert.equal(
    job["runs-on"],
    matrixRunnerExpr,
    `${source}: jobs.${jobName}.runs-on must bind to ${matrixRunnerExpr}`,
  );
  const strategy = asRecord(
    job.strategy,
    `${source}: jobs.${jobName}.strategy`,
  );
  const matrix = asRecord(
    strategy.matrix,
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

  const found: string[] = [];
  for (let i = 0; i < matrix.include.length; i++) {
    const rowLabel = `${source}: jobs.${jobName}.strategy.matrix.include[${i}]`;
    const row = asRecord(matrix.include[i], rowLabel);
    found.push(asLiteralString(row.target, `${rowLabel}.target`));
    asLiteralString(row.runner, `${rowLabel}.runner`);
  }

  const unique = new Set(found);
  assert.equal(
    unique.size,
    found.length,
    `Duplicate target entries in ${source}: ${found.join(", ")}`,
  );
  const expected = TARGETS.map((target) => target.id).sort();
  assert.deepEqual(
    [...unique].sort(),
    expected,
    `${source} jobs.${jobName} matrix targets must match TARGETS in packages/launcher/src/targets.ts`,
  );
}

export function checkBuildWorkflowYaml(
  yamlText: string,
  source = ".github/workflows/build-binaries.yml",
): void {
  const workflow = parseWorkflow(yamlText, source);
  const jobs = asRecord(workflow.jobs, `${source}: jobs`);
  assertMatrixJob(jobs, "build", source);

  const smoke = asRecord(jobs.smoke, `${source}: jobs.smoke`);
  assert.equal(
    smoke.uses,
    "./.github/workflows/smoke.yml",
    `${source}: jobs.smoke must call ./.github/workflows/smoke.yml`,
  );
  assert.ok(
    needsList(smoke.needs, `${source}: jobs.smoke.needs`).includes("build"),
    `${source}: jobs.smoke must depend on build`,
  );

  const stage = asRecord(jobs.stage, `${source}: jobs.stage`);
  const stageNeeds = needsList(stage.needs, `${source}: jobs.stage.needs`);
  assert.ok(
    stageNeeds.includes("build") && stageNeeds.includes("smoke"),
    `${source}: jobs.stage must depend on both build and smoke`,
  );
}

export function checkSmokeWorkflowYaml(
  yamlText: string,
  source = ".github/workflows/smoke.yml",
): void {
  const workflow = parseWorkflow(yamlText, source);
  const jobs = asRecord(workflow.jobs, `${source}: jobs`);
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
