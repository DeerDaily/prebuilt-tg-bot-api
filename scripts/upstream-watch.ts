import { appendFile } from "node:fs/promises";
import process from "node:process";
import { bump } from "./bump-upstream.ts";
import { command, isMain } from "./command.ts";
import { readUpstreamPin } from "./manifests.ts";
import {
  compareBaseVersions,
  type ParsedUpstreamVersion,
  parseCmakeVersion,
  parseUpstreamVersion,
  versionParts,
} from "./versions.ts";

// Note: upstream-watch.yml runs this script before `npm ci`, so this module
// and its transitive imports must depend only on Node built-ins.

export interface UpstreamTag {
  name: string;
  commit: { sha: string };
}

export interface UpstreamUpdatePlan {
  changed: true;
  ref: string;
  version: string;
  tag: string | null;
}

export type UpstreamPlanResult = { changed: false } | UpstreamUpdatePlan;

export interface UpstreamWatchIo {
  resolveTagCommit(tag: string): Promise<string>;
  readCmakeAtHead(): Promise<{ ref: string; text: string }>;
}

export async function planUpstreamUpdate(
  pinnedVersion: string,
  tags: readonly UpstreamTag[],
  io: UpstreamWatchIo,
): Promise<UpstreamPlanResult> {
  const pinnedBase = versionParts(pinnedVersion).base;
  const releases = tags
    .map((tag) => ({ tag, parsed: parseUpstreamVersion(tag.name) }))
    .filter(
      (
        entry,
      ): entry is {
        tag: UpstreamTag;
        parsed: ParsedUpstreamVersion;
      } => entry.parsed !== undefined,
    );
  releases.sort((a, b) => compareBaseVersions(b.parsed.base, a.parsed.base));
  const latestRelease = releases[0];
  if (latestRelease) {
    if (compareBaseVersions(latestRelease.parsed.base, pinnedBase) <= 0) {
      return { changed: false };
    }
    // Resolve annotated tags through the commits API to an immutable commit.
    const ref = await io.resolveTagCommit(latestRelease.tag.name);
    return {
      changed: true,
      ref,
      version: latestRelease.parsed.canonical,
      tag: latestRelease.tag.name,
    };
  }
  const cmakeHead = await io.readCmakeAtHead();
  const parsed = parseCmakeVersion(cmakeHead.text);
  if (!parsed) {
    throw new Error(
      "Upstream CMake version declaration changed; manual review required",
    );
  }
  if (compareBaseVersions(parsed.base, pinnedBase) <= 0) {
    return { changed: false };
  }
  return {
    changed: true,
    ref: cmakeHead.ref,
    version: parsed.canonical,
    tag: null,
  };
}

async function main(): Promise<void> {
  const pin = await readUpstreamPin("upstream.json");
  const api = async (path: string) =>
    JSON.parse(await command("gh", ["api", `repos/${pin.repository}/${path}`]));
  const tags = JSON.parse(
    await command("gh", [
      "api",
      "--paginate",
      "--slurp",
      `repos/${pin.repository}/tags?per_page=100`,
    ]),
  ).flat() as UpstreamTag[];

  const plan = await planUpstreamUpdate(pin.version, tags, {
    resolveTagCommit: async (tag) =>
      (await api(`commits/${encodeURIComponent(tag)}`)).sha as string,
    readCmakeAtHead: async () => {
      const commits = await api("commits?path=CMakeLists.txt&per_page=1");
      const ref = commits[0].sha as string;
      const file = await api(`contents/CMakeLists.txt?ref=${ref}`);
      const text = Buffer.from(
        (file.content as string).replace(/\s/g, ""),
        "base64",
      ).toString("utf8");
      return { ref, text };
    },
  });

  if (!plan.changed) {
    console.log(`No newer upstream version (pinned ${pin.version}).`);
    return;
  }
  await bump(plan.ref, plan.version, plan.tag);
  const output = process.env.GITHUB_OUTPUT;
  if (output) {
    await appendFile(output, `version=${plan.version}\nchanged=true\n`);
  }
}

if (isMain(import.meta)) await main();
