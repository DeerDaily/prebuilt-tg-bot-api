# ADR 0001: native npm payloads with a TypeScript launcher

Status: implemented; first public registry release requires maintainer trusted-publisher migration and 2FA approval.

## Decision

Ship unmodified `tdlib/telegram-bot-api` as four native npm platform packages
and an independently versioned npm launcher (`@deerdaily/bot-api`) generated
from zero-dependency TypeScript source targeting both Node.js 22+ and Deno 2.9+
(via `npm:`, without JSR). Package names encode OS and CPU; binary versions
describe upstream releases. The launcher directly lists the four exact platform
packages in `optionalDependencies` and resolves the host binary in
`packages/launcher/src/binary.ts`, eliminating the intermediate resolver
meta-package.

WebAssembly was rejected: the server's incoming HTTP listener, outbound
webhooks, and threaded TDLib scheduler cannot be ported to Emscripten's sockets
and threads without maintaining a server fork. Native subprocesses preserve
upstream behavior; OS/container isolation is the appropriate boundary for the
child.

The CLI never parses flags. A separate API constructs named options and owns
HTTP readiness (`GET http://<host>:<port>/` expecting Bot API's `404` JSON
`{ ok: false, error_code: 404 }` response) and graceful shutdown. Both share
lifecycle handling. The override `TELEGRAM_BOT_API_BINARY` skips native-package
resolution, but cannot remove the optional platform packages from the package
graph.

## Pinning and cache

Exact `optionalDependencies` pins give npm and Deno a deterministic dependency
graph and registry integrity checks without `postinstall` scripts. Package
manager caches handle deduplication; there is no binary downloader, custom
cache, or runtime checksum mechanism. Release `SHA256SUMS` are for separately
downloaded GitHub Release artifacts, not a second launcher cache protocol.

The launcher resolves `@deerdaily/bot-api-<platform>-<arch>` directly from
`process.platform` and `process.arch` using `createRequire(import.meta.url)`.
Because Linux packages ship fully static musl binaries and omit `"libc"`, no
runtime libc detection or shell probe is required.

## Platform choices and deviations from the initial brief

- **Upstream tags:** the GitHub tags endpoint was empty on 2026-09-25. Pin the
  immutable version-declaration commit for 10.3, not a nonexistent `v10.3` tag
  and not moving `master`. Watch numeric tags when available, otherwise CMake
  version changes. Same-version rebuilds require `-build.N`.
- **Linux:** fully static musl servers work on both glibc and musl hosts. Ship
  one package per CPU (`linux-x64`, `linux-arm64`) with no `"libc"` constraint,
  avoiding redundant `-musl` packages and runtime libc detection. Native x64 and
  arm64 Blacksmith runners handle native builds without cross-toolchain
  complexity (ordinary CI and smoke tests stay on GitHub-hosted runners).
- **macOS:** support Apple Silicon only, using Blacksmith macOS 15 runners for
  native builds and smoke tests (ordinary CI stays on GitHub-hosted `macos-15`).
  Intel macOS is no longer supported. Link OpenSSL/zlib statically; keep the
  system C/C++ frameworks. Target macOS 15+, matching the native CI runners and
  Homebrew bottles. Reject linker warnings about dependencies built for a newer
  macOS. Ad-hoc signing provides a valid code signature, not notarization or
  automatic quarantine removal. Document the `xattr` fallback honestly.
- **Windows:** upstream explicitly documents MSVC/vcpkg builds. Keep x64 in the
  build and smoke matrix using Blacksmith Windows runners for native builds
  (ordinary CI and smoke tests stay on GitHub-hosted `windows-latest`); success
  is required before publication. Use static vcpkg dependencies and terminate
  the child for supported console shutdown signals. Windows arm64 is outside the
  agreed native matrix. Set `CMAKE_POLICY_DEFAULT_CMP0091=NEW` before
  configuration and verify the resulting executable imports no VC runtime,
  OpenSSL, or zlib DLLs.
- **Alpine / musl & Deno:** both Linux packages are installed and tested through
  native Node under `node:24-alpine`, and all four targets are exercised under
  Deno 2.9+ via `npm:` with fresh `DENO_DIR`, `TELEGRAM_BOT_API_BINARY` unset,
  and minimal `--no-prompt` permission flags (older Deno 2.x releases such as
  2.0.0 exit before a detached child finishes graceful shutdown).
- **Help output:** upstream uses its logging subsystem and may write help to
  stderr. Smoke tests inspect both streams and preserve them; they do not
  rewrite upstream output just to satisfy a stdout-only assertion.
- **Reproducibility:** source/submodules are immutable. CI dependency revisions
  are currently supplied by Alpine, Homebrew, and the runner vcpkg checkout, so
  bit-identical rebuilds are not guaranteed. Rebuild versions (`-build.N`)
  identify changes.

## Release safety

Live publication requires human maintainer npm 2FA and is strictly separated
from CI:

- GitHub Actions uses stage-only npm Trusted Publishers (`createStagedPackage`
  only, no `NPM_TOKEN`/`NODE_AUTH_TOKEN`) to auto-stage packages on `main` via
  `npm stage publish --access public --provenance`.
- `build-binaries.yml` triggers on `main` only for explicit native build inputs
  (`upstream.json`, `scripts/build-linux.sh`, `scripts/build-macos.sh`,
  `scripts/build-windows.ps1`) or `workflow_dispatch`, stages the four platform
  packages after smoke tests pass, records stage IDs and SHA-512 integrities in
  `$GITHUB_STEP_SUMMARY`, and creates draft GitHub Release `binaries-v<version>`
  bound to the exact verified bytes (refusing to overwrite conflicting drafts or
  modify published releases).
- `publish-launcher.yml` runs on `ubuntu-24.04` only (zero Blacksmith spend),
  stages `@deerdaily/bot-api` only after all four pinned binary versions are
  confirmed live on npm, and exits cleanly as a no-op if the launcher version is
  already live or waiting on binary approval.
- Maintainers approve staged packages with npm 2FA (batch approval in npmjs.com
  Staged Packages or `npm stage approve`) and publish the draft GitHub Release
  after binaries are live.

No native artifact is built on a developer machine as part of this repository's
workflow. Local tests use trivial scripts for the subprocess and HTTP listener.
Registry namespaces remain a maintainer action.
