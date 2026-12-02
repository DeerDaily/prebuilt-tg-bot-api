# ADR 0001: native npm payloads with a TypeScript launcher

Status: implemented; first public registry release requires maintainer setup.

## Decision

Ship unmodified `tdlib/telegram-bot-api` as four native npm packages, a small
npm resolver meta-package, and an independently versioned npm launcher generated
from TypeScript source for Node.js. Package names encode OS and CPU; versions
describe upstream releases. The meta-package lists exact optional dependencies,
and the launcher pins one exact meta-package version in `package.json`.

WebAssembly was rejected: the server's incoming HTTP listener, outbound
webhooks, and threaded TDLib scheduler cannot be ported to Emscripten's sockets
and threads without maintaining a server fork. Native subprocesses preserve
upstream behavior; OS/container isolation is the appropriate boundary for the
child.

The CLI never parses flags. A separate API constructs named options and owns
readiness and graceful shutdown. Both share lifecycle handling. The override
`TELEGRAM_BOT_API_BINARY` skips native-package resolution, but cannot remove the
`@deerdaily/bot-api-binaries` dependency from the package graph.

## Pinning and cache

An exact npm dependency pin gives npm a deterministic dependency graph and
registry integrity checks. Package manager caches handle deduplication. There is
no binary downloader, custom cache, or runtime checksum mechanism. Release
SHA256SUMS are for separately downloaded artifacts, not a second launcher cache
protocol.

The resolver selects `@deerdaily/bot-api-<platform>-<arch>` directly from
`process.platform` and `process.arch`. Because Linux packages ship fully static
binaries and omit `"libc"`, no runtime libc detection or shell probe is
required.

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
  Intel macOS is no longer supported.
  Link OpenSSL/zlib statically; keep the system C/C++ frameworks.
  Target macOS 15+, matching the native CI runners and Homebrew bottles. The
  initial 13.0 deployment flag did not make the prebuilt dependency objects
  compatible with macOS 13: the linker warned that they targeted macOS 15.
  Raising the declared minimum corrects that unsupported compatibility claim.
  Reject such linker warnings in future builds; older OS support would require
  compatible dependency builds and tests on the older OS. Ad-hoc signing
  provides a valid code signature, not notarization or automatic quarantine
  removal. Document the xattr fallback honestly.
- **Windows:** upstream explicitly documents MSVC/vcpkg builds. Keep x64 in the
  build and smoke matrix using Blacksmith Windows runners for native builds
  (ordinary CI and smoke tests stay on GitHub-hosted `windows-latest`); success
  is required before publication. Use static
  vcpkg dependencies and terminate the child for supported console shutdown
  signals. Windows arm64 is outside the agreed native matrix. Upstream's CMake
  minimum leaves CMP0091 on its old behavior, which ignores
  `CMAKE_MSVC_RUNTIME_LIBRARY`. Set `CMAKE_POLICY_DEFAULT_CMP0091=NEW` before
  configuration and verify the resulting executable imports no VC runtime,
  OpenSSL, or zlib DLLs. The first CI artifact exposed this despite passing help
  on a runner with the redistributable installed.
- **Alpine / musl:** both Linux packages are installed and tested through native
  Node under `node:24-alpine`.
- **help output:** upstream uses its logging subsystem and may write help to
  stderr. Smoke tests inspect both streams and preserve them; they do not
  rewrite upstream output just to satisfy a stdout-only assertion.
- **reproducibility:** source/submodules are immutable. CI dependency revisions
  are currently supplied by Alpine, Homebrew, and the runner vcpkg checkout, so
  bit-identical rebuilds are not guaranteed. Rebuild versions identify changes.

## Release safety

Public publishing requires maintainer approval and is separate from builds.
GitHub OIDC may only stage npm packages; the maintainer approves selected stages
locally with 2FA without downloading native payloads. A binary release requires
successful ordinary CI and a same-commit native build/smoke run. Saved tarballs
and receipts support exact-byte retries. All platforms become public before the
meta-package, and GitHub Release finalization verifies their public integrities.
No reusable registry tokens are passed to jobs. Pre-publication tests use
temporary loopback registries.

No native artifact is built on a developer machine as part of this repository's
workflow. Local tests use trivial scripts for the subprocess and HTTP listener.
Registry namespaces remain a maintainer action.
