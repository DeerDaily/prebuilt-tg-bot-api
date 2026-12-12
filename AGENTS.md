# Agent guidelines

Judgment calls that architecture, types, lint, tests, and CI cannot enforce.
See `CONTRIBUTING.md` and `RELEASING.md` for setup, checks, and release flows.

- Ship `tdlib/telegram-bot-api` unmodified: never patch, fork, or vendor it.
- Keep `packages/launcher/cli.ts` strictly passthrough: never parse CLI flags
  there; named options belong only in the programmatic API.
- Never add install/lifecycle scripts, binary downloaders, custom caches, or
  runtime libc/shell probes to `@deerdaily/bot-api` or its binary packages.
- Preserve the two-domain release boundary: CI only stages via stage-only OIDC
  Trusted Publishers; live publication is human-only with npm 2FA. Never wire
  `NPM_TOKEN`/`NODE_AUTH_TOKEN` or direct `npm publish` in CI.
- Native C++ builds are CI-only: locally, never install native toolchains,
  build `tdlib/telegram-bot-api`, or spoof `CI=true` to run build scripts.
- Never work around missing CA roots by disabling TLS verification.
- Keep `README.md`, `RELEASING.md`, and `KIV.md` explicit about unverified
  claims; mark nothing verified until CI or a release actually exercises it.
