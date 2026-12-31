# Releasing

Releases follow a strict two-domain boundary:

1. **CI auto-staging (GitHub Actions OIDC):** CI builds, smoke-tests, and runs
   `npm stage publish --access public --provenance --tag <latest|build>` using
   stage-only npm Trusted Publishers (`createStagedPackage` permission only).
   CI never publishes packages live and never receives `NPM_TOKEN` or
   `NODE_AUTH_TOKEN`.
2. **Human-only live publication (maintainer npm 2FA):** A maintainer reviews
   the workflow summary (stage IDs and tarball SHA-512 integrities) and approves
   the staged packages with npm 2FA via npmjs.com **Staged Packages** (batch
   approval) or `npm stage approve <stage-id>` locally.

## Rollout prerequisite: npm Trusted Publisher migration

**Complete this migration before the first run of the updated workflows on
`main`.** The package graph now has five active packages under `@deerdaily`:
four native platform packages (`bot-api-linux-x64`, `bot-api-linux-arm64`,
`bot-api-darwin-arm64`, `bot-api-win32-x64`) and the launcher (`bot-api`).
`@deerdaily/bot-api-binaries` has been retired.

Use Node 24 and npm 12 after an interactive `npm login` with account 2FA:

1. **Update the four binary Trusted Publishers to `build-binaries.yml`** with
   owner `DeerDaily`, repository `prebuilt-tg-bot-api`, **no GitHub environment
   constraint** (remove the previous `release` environment), and
   `--allow-stage-publish` (`createStagedPackage` only):

   ```sh
   for pkg in bot-api-linux-x64 bot-api-linux-arm64 bot-api-darwin-arm64 bot-api-win32-x64; do
     npm trust github "@deerdaily/$pkg" \
       --repository DeerDaily/prebuilt-tg-bot-api \
       --file build-binaries.yml \
       --allow-stage-publish
     npm trust list "@deerdaily/$pkg" --json
   done
   ```

2. **Update the launcher Trusted Publisher to `publish-launcher.yml`** with
   owner `DeerDaily`, repository `prebuilt-tg-bot-api`, **no GitHub environment
   constraint**, and `--allow-stage-publish` (`createStagedPackage` only):

   ```sh
   npm trust github @deerdaily/bot-api \
     --repository DeerDaily/prebuilt-tg-bot-api \
     --file publish-launcher.yml \
     --allow-stage-publish
   npm trust list @deerdaily/bot-api --json
   ```

3. **Verify permissions and remove obsolete publishers:**
   - Confirm via `npm trust list <package> --json` that every active package
     grants **only** `createStagedPackage` (remove any publisher granting
     `createPackage` or referencing the old `publish-binaries.yml` workflow or
     old repository owner).
   - Remove the trusted publisher for the retired `@deerdaily/bot-api-binaries`
     package (as well as the previously retired `bot-api-linux-x64-musl`,
     `bot-api-linux-arm64-musl`, and `bot-api-darwin-x64` skeletons).
   - Preserve each active package's **Require two-factor authentication and
     disallow tokens** setting in npmjs.com web settings (`npm trust list` does
     not expose that separate setting). Revoke any unused automation tokens.

> [!NOTE]
> The five active packages were previously bootstrapped on npm with
> nonfunctional `0.0.0-bootstrap.0` skeletons so Trusted Publishers could be
> configured. **Do not repeat that publication or point dependencies at it.**
> The first approved functional versions replace `latest`.

No publishing credentials are needed for ordinary CI or native smoke tests
(which use a temporary loopback registry).

References: [npm staged publishing](https://docs.npmjs.com/staged-publishing/),
[npm trusted publishers](https://docs.npmjs.com/trusted-publishers/).

## Two version streams

- **Binaries (`upstream.json`):** All four platform packages share the exact
  version in `upstream.json`; `scripts/assemble.ts` generates their manifests
  under `dist/binaries/`. Rebuilds of the same upstream Bot API version use
  `-build.N` (staged with `--tag build`); stable versions are staged with
  `--tag latest`. Never overwrite a published version.
- **Launcher (`packages/launcher/package.json`):** Versioned independently from
  binaries; `scripts/build-npm.ts` derives all four exact binary package pins
  under `optionalDependencies` from `upstream.json` and
  `packages/launcher/src/targets.ts`. A launcher-only release leaves
  `upstream.json` untouched and triggers zero native rebuilds.

Scheduled upstream checks are disabled. To check for a new upstream Bot API
release, manually dispatch `upstream-watch.yml` (which opens a PR when Actions
is allowed to create PRs). To perform a manual upstream bump or rebuild:

```sh
node scripts/bump-upstream.ts <40-character-sha> <x.y.z-or-x.y.z-build.N> [upstream-tag]
```

The script updates `upstream.json` and advances the launcher patch version in
`packages/launcher/package.json`. Review the resulting diff in a PR before
merging to `main`.

## Releasing binaries (`build-binaries.yml`)

`build-binaries.yml` runs on `main` only (both `build` and `stage` are guarded
with `if: github.ref == 'refs/heads/main'`):

- **Automatic trigger:** pushing to `main` touching `upstream.json`,
  `scripts/build-linux.sh`, `scripts/build-macos.sh`, or
  `scripts/build-windows.ps1`.
- **Manual trigger:** `workflow_dispatch` on `main`, with an optional
  `dry_run` boolean (default `false`). Setting `dry_run=true` skips **both** npm
  staging and GitHub Release writes while still building, smoke-testing,
  assembling, and writing the summary.

Pipeline stages:

1. **`build` (Blacksmith runners):** Compiles unmodified `tdlib/telegram-bot-api`
   for `linux-x64`, `linux-arm64`, `darwin-arm64`, and `win32-x64`, verifies
   `--help`, and uploads `native-<target>` artifacts.
2. **`smoke`:** Assembles packages, checks Windows static MSVC
   linkage, runs Node install + `--help` + HTTP smoke, runs Deno `npm:` CLI and
   `startBotApiServer()` smoke (`--no-prompt`, `TELEGRAM_BOT_API_BINARY` unset),
   and runs Alpine/musl smoke for Linux targets.
3. **`stage` (`ubuntu-24.04`, `npm@12`, OIDC):**
   - Assembles the four platform packages from `native-*` artifacts and verifies
     versions and tarball hashes.
   - For each package, checks the npm registry, distinguishing confirmed-absent
     (HTTP 404) from already-live (HTTP 200) and registry/network errors:
     - If **absent**, runs `npm stage publish <tarball> --access public --provenance --tag <latest|build> --json` and validates the receipt's stage ID, integrity, and shasum.
     - If **already live**, compares `dist.integrity` against the assembled
       tarball and skips only when bytes match (failing if they differ).
     - On a **pending-stage conflict**, fails cleanly with a message naming the
       package and run for maintainer review in npmjs.com Staged Packages.
   - Always writes a Markdown summary table to `$GITHUB_STEP_SUMMARY` preserving
     every succeeded stage ID and tarball SHA-512 integrity even if a later
     package fails.
   - Once all four packages are staged or verified live with matching integrity,
     creates (or resumes) draft GitHub Release `binaries-v<version>` containing
     the exact raw binaries, `SHA256SUMS`, and `LICENSES.tar.gz`. It refuses to
     overwrite a conflicting draft or modify an already-published release.

Maintainer approval steps:

1. Open the `build-binaries.yml` workflow summary and verify the commit SHA,
   package versions, stage IDs, and tarball SHA-512 integrities.
2. Approve all four binary stages with npm 2FA in npmjs.com **Staged Packages**
   (batch approval) or via `npm stage approve <stage-id>`.
3. Once all four packages are live on npm, review and publish the draft GitHub
   Release `binaries-v<version>`.

## Releasing the launcher (`publish-launcher.yml`)

1. Merge the launcher version bump and wait for the **CI** push run on
   `main` to pass for that commit. Confirm all four pinned binary packages are
   live on npm. A successful PR check alone is insufficient.
2. Check out that commit and push a new tag manually. Prefix the exact
   version in `packages/launcher/package.json` with `v`. Stable tags such as
   `v0.1.0` stage under `latest`. Rebuild tags such as `v0.1.0-build.1` stage
   under `build` and leave `latest` unchanged.

   ```sh
   version=$(node -p "require('./packages/launcher/package.json').version")
   tag="v$version"
   git tag "$tag" && git push origin "refs/tags/$tag"
   ```

3. Pushing the new tag starts `publish-launcher.yml`. Its read-only job
   requests the latest `ci.yml` push run on `main` for the exact commit once.
   Missing, unfinished or unsuccessful CI blocks staging. If CI was still
   running, retry launcher staging after CI passes. For a transient CI failure,
   re-run the original `main` push run. A manual CI dispatch does not satisfy
   the `event=push` filter. Moving a tag fails verification. If the tag targeted
   the wrong commit, check pending npm stages, bump the launcher version and
   push a fresh tag.
4. The staging job builds and packs the tagged launcher on `ubuntu-24.04`.
   A tag/version mismatch fails. For an already-live launcher version, matching
   tarball integrity makes the run a no-op. Different bytes fail verification.
   For a new version, missing binaries fail the run and the summary lists
   the packages to approve before retrying.
   Otherwise the job stages the tarball via OIDC and records its stage ID and
   SHA-512 integrity. Review any pending-stage conflict on npm before retrying.

Manual dispatches use the same CI check. To retry staging, select the existing
tag. To validate without staging, set `dry_run=true` on the tag or on `main`.
Dry runs on `main` also fail if a new launcher version pins any binary
that is still missing from npm.

```sh
gh workflow run publish-launcher.yml --ref "$tag"
gh workflow run publish-launcher.yml --ref main -f dry_run=true
```

Maintainer approval steps:

1. Open the `publish-launcher.yml` workflow summary and verify the stage ID and
   tarball SHA-512 integrity.
2. Approve the staged `@deerdaily/bot-api` package with npm 2FA on npmjs.com
   **Staged Packages** or via `npm stage approve <stage-id>`.
3. After the first functional release is live, remove pending-publication notes
   from both READMEs and optionally deprecate the old `0.0.0-bootstrap.0`
   skeletons.

## Recovery and conflict handling

- **Pending-stage conflict:** If npm already holds an unapproved stage for a
  version, inspect it in npmjs.com **Staged Packages** (or `npm stage list` /
  `npm stage view <id>`). Compare its integrity against the workflow summary:
  approve it if it matches the intended build, or reject it before retrying. Do
  not reuse a version for different published bytes; bump to `-build.N` (or a
  new launcher patch) instead.
- **Partial binary staging:** Check the workflow summary (`$GITHUB_STEP_SUMMARY`)
  for any packages that already succeeded before the failure. Their stage IDs
  and SHA-512 integrities are preserved in the summary even on failure.
- **Draft release conflicts:** `stage-binaries.ts` never overwrites an existing
  draft with a different commit or different asset SHA-256 digests, and never
  modifies an already-published GitHub Release.

## Build environment and verification

Runner assignments live in `.github/workflows/` (not duplicated here). Linux
uses native x64/arm64 build runners with Alpine 3.22 and static OpenSSL, zlib,
musl, and compiler runtimes. Each Linux package omits `"libc"` so the same
static binary serves both glibc and musl hosts. macOS targets 15+ on Apple
Silicon for native builds and smoke tests, with static OpenSSL (pinned source
release, system CA paths) and Homebrew zlib, system libraries, and ad-hoc code
signing. The build rejects linker warnings about dependencies built for a newer
macOS than the deployment target. Windows uses native x64 build runners with
MSVC and vcpkg static dependencies. Ordinary CI uses Groundbox for lint and
the default Linux, macOS, and Windows checks. Linux and Windows smoke tests
use GitHub-hosted runners. The upstream source and submodule commits are pinned.

Runner images, distribution package revisions, Homebrew, and the runner's vcpkg
baseline can evolve; these are repeatable CI recipes, not a claim of
byte-for-byte reproducibility. Use a rebuild version (`-build.N`) if those
environments change the shipped bytes.

Smoke tests verify exit code zero, upstream help text, the server's HTTP `404`
JSON response (`{ ok: false, error_code: 404 }`), listener release after
`stop()`, Deno `npm:` CLI and `startBotApiServer()` execution with `--no-prompt`
and `TELEGRAM_BOT_API_BINARY` unset, and Alpine Node installation for Linux
targets.
