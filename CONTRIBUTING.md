# Contributing

This repository packages the unmodified Telegram Bot API server with a
TypeScript launcher for Node.js. See the [README](README.md) for usage, the
[architecture decision](docs/adr/0001-prebuilt-binaries.md) for design
rationale, and [KIV.md](KIV.md) for maintainer follow-ups.

## Development setup

Use Node 24 to match CI. From a checkout, install development dependencies and
run:

```sh
npm ci --ignore-scripts
npm run verify
npm run versions
```

`verify` checks TypeScript types and runs the launcher, meta-package, and script
test suites. It also generates and tests the npm launcher. `versions` checks
that manifests and binary pins agree.

Local tests use scripts in place of the native server. No C++ toolchain,
registry credentials, or Telegram credentials are needed. To try the launcher
with an existing server:

```sh
TELEGRAM_BOT_API_BINARY=/path/to/existing/server npm run dev -- --help
```

`scripts/local-resolve.mjs` maps `@deerdaily/bot-api-binaries` to the checked-in
resolver for pre-publication work. Production uses the installed npm dependency.

**All native builds belong in GitHub Actions.** Do not install native build
tools or run the native build scripts locally as part of this project's
development workflow.

## Repository layout

| Path                 | Purpose                                                                           |
| -------------------- | --------------------------------------------------------------------------------- |
| `packages/launcher/` | TypeScript CLI, API, lifecycle handling, and tests.                               |
| `packages/binaries/` | Platform package manifests and the binary resolver meta-package.                  |
| `scripts/`           | Version checks, npm conversion, native build recipes, packaging, and smoke tests. |
| `.github/workflows/` | Checks, native builds, publication, and upstream monitoring.                      |
| `upstream.json`      | Immutable upstream source pin and native package version.                         |
| `licenses/`          | License texts bundled with native packages.                                       |

Make launcher changes in the TypeScript source. `scripts/build-npm.mjs`
generates the Node package under `dist/npm-launcher/`; do not edit generated
output. Keep the CLI's argument passthrough behavior separate from the API's
named options.

## Validation

Run `npm run verify`, `npm run versions`, and `npm run check-package` before
submitting changes (or let CI run them on a pull request). Add or update
relevant tests when changing launcher behavior or package resolution.

Ordinary CI also runs:

```sh
npm run check-package
```

This uses JavaScript-only npm fixtures and a temporary loopback registry to
verify optional-dependency platform filtering and package installation without
creating public registry entries.

Native changes are validated by `build-binaries.yml` and its smoke matrix in
GitHub Actions. The matrix checks startup and package selection across all four
supported platform packages, and verifies Linux package installation and
startup with native Node under Alpine.

Optional credentials enable HTTP smoke tests. These checks do not establish
clean-machine HTTPS trust, sustained-load behavior, or compatibility with every
enterprise DNS configuration. Follow-up coverage is tracked in [KIV.md](KIV.md).

## Version changes and releases

Binary packages and `bot-api-binaries` share the version recorded in
`upstream.json`; rebuilds use `-build.N`. The launcher has its own version and
pins an exact binary version in `packages/launcher/package.json`. Launcher-only
fixes keep that pin; adopting a new upstream server requires a launcher release.

At bootstrap, upstream had no Git tags. The initial pin is the immutable
[commit declaring version 10.3](https://github.com/tdlib/telegram-bot-api/commit/2efabc722e9493b9cac450233198d09e5cea0573).
The watcher prefers version tags when available; otherwise it watches changes to
the declared CMake version, not arbitrary master commits.

Follow [RELEASING.md](RELEASING.md) for version bump commands, registry setup,
build dispatch, and publication. Keep maintainer follow-ups in [KIV.md](KIV.md)
and user-facing instructions in the README.
