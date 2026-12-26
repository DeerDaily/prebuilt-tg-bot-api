# Contributing

This repository packages the unmodified Telegram Bot API server with a
TypeScript launcher for Node.js or Deno. See the [README](README.md) for usage,
the [architecture decision](docs/adr/0001-prebuilt-binaries.md) for design
rationale, and [KIV.md](KIV.md) for maintainer follow-ups.

## Development setup

Use Node 24 and npm 12 to match CI. On Linux and macOS, the launcher workflow
test also uses Bash and `jq`. Run these commands from your checkout.

```sh
npm ci --ignore-scripts
npm run verify
```

`verify` checks lint rules, formatting, import order, and TypeScript types, then
runs the launcher and script test suites, including manifest, binary-pin, and
workflow-matrix consistency checks. It also generates and tests the npm
launcher.

Biome is the project's linter and formatter. It uses the settings in
`biome.json` and respects `.gitignore`, including generated output and binaries.
Use these commands while editing:

```sh
npm run lint          # Check lint rules, formatting, and import order
npm run lint:fix      # Apply safe lint fixes, formatting, and import sorting
npm run format        # Format files
npm run format:check  # Check formatting without changing files
```

For editor integration, install the [Biome extension](https://biomejs.dev/configuration/editors/)
and select Biome as the formatter for supported files.

Local tests use scripts in place of the native server. No C++ toolchain,
registry credentials, or Telegram credentials are needed. To try the launcher
with an existing server:

```sh
TELEGRAM_BOT_API_BINARY=/path/to/existing/server npm run dev -- --help
```

**All native builds belong in GitHub Actions.** Do not install native build
tools or run the native build scripts locally as part of this project's
development workflow.

## Repository layout

| Path                 | Purpose                                                                           |
| -------------------- | --------------------------------------------------------------------------------- |
| `packages/launcher/` | TypeScript CLI, API, lifecycle handling, and tests.                               |
| `scripts/`           | Version checks, npm conversion, native build recipes, packaging, and smoke tests. |
| `.github/workflows/` | Checks, native builds, publication, and upstream monitoring.                      |
| `upstream.json`      | Immutable upstream source pin and native package version.                         |
| `licenses/`          | License texts bundled with native packages.                                       |

Make launcher changes in the TypeScript source. `scripts/build-npm.ts`
generates the npm package under `dist/npm-launcher/`; do not edit generated
output. Keep the CLI's argument passthrough behavior separate from the API's
named options.

## Validation

Run `npm run verify` and `npm run check-package` before submitting changes (or
let CI run them on a pull request). Add or update relevant tests when changing
launcher behavior or package resolution.

`npm run check-package` uses JavaScript-only npm fixtures and a temporary
loopback registry to verify optional-dependency platform filtering and package
installation without creating public registry entries.

Native changes are validated by `build-binaries.yml` and its smoke matrix in
GitHub Actions. The matrix checks startup and package selection across all four
supported platform packages, and verifies Linux package installation and
startup with native Node under Alpine.

These checks do not establish clean-machine HTTPS trust, sustained-load
behavior, or compatibility with every enterprise DNS configuration. Follow-up
coverage is tracked in [KIV.md](KIV.md).

## Version changes and releases

Binary packages share the version recorded in `upstream.json`; rebuilds use
`-build.N`, and `scripts/assemble.ts` generates their platform manifests under
`dist/binaries/`. The launcher has its own version in
`packages/launcher/package.json`, and `scripts/build-npm.ts` derives the four
exact binary package pins under `optionalDependencies` from `upstream.json` and
`packages/launcher/src/targets.ts`. Launcher-only fixes leave `upstream.json`
untouched; adopting a new upstream server requires a launcher release.

At bootstrap, upstream had no Git tags. The initial pin is the immutable
[commit declaring version 10.3](https://github.com/tdlib/telegram-bot-api/commit/2efabc722e9493b9cac450233198d09e5cea0573).
The watcher prefers version tags when available; otherwise it watches changes to
the declared CMake version, not arbitrary master commits.

Follow [RELEASING.md](RELEASING.md) for version bump commands, registry setup,
build dispatch, and publication. Keep maintainer follow-ups in [KIV.md](KIV.md)
and user-facing instructions in the README.
