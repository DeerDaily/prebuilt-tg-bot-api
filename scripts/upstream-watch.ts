import { appendFile } from "node:fs/promises";
import process from "node:process";
import { bump } from "./bump-upstream.ts";
import { command } from "./command.ts";
import { readUpstreamPin } from "./manifests.ts";
import {
  type BaseVersion,
  compareBaseVersions,
  type ParsedUpstreamVersion,
  parseCmakeVersion,
  parseUpstreamVersion,
  versionParts,
} from "./versions.ts";

// Note: upstream-watch.yml runs this script before `npm ci`, so this module
// and its transitive imports must depend only on Node built-ins.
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
).flat() as Array<{ name: string; commit: { sha: string } }>;
const releases = tags
  .map((tag) => ({ tag, parsed: parseUpstreamVersion(tag.name) }))
  .filter(
    (
      entry,
    ): entry is {
      tag: { name: string; commit: { sha: string } };
      parsed: ParsedUpstreamVersion;
    } => entry.parsed !== undefined,
  );
releases.sort((a, b) => compareBaseVersions(b.parsed.base, a.parsed.base));
let ref: string, version: string, base: BaseVersion, tag: string | null;
const latestRelease = releases[0];
if (latestRelease) {
  tag = latestRelease.tag.name;
  // Resolve annotated tags through the commits API to an immutable commit.
  ref = (await api(`commits/${encodeURIComponent(tag)}`)).sha;
  version = latestRelease.parsed.canonical;
  base = latestRelease.parsed.base;
} else {
  const commits = await api("commits?path=CMakeLists.txt&per_page=1");
  ref = commits[0].sha;
  const file = await api(`contents/CMakeLists.txt?ref=${ref}`);
  const cmake = atob(file.content.replace(/\s/g, ""));
  const parsed = parseCmakeVersion(cmake);
  if (!parsed) {
    throw new Error(
      "Upstream CMake version declaration changed; manual review required",
    );
  }
  version = parsed.canonical;
  base = parsed.base;
  tag = null;
}
if (compareBaseVersions(base, versionParts(pin.version).base) <= 0) {
  console.log(`No newer upstream version (pinned ${pin.version}).`);
} else {
  await bump(ref, version, tag);
  const output = process.env.GITHUB_OUTPUT;
  if (output) await appendFile(output, `version=${version}\nchanged=true\n`);
}
