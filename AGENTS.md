# Agent guidelines

See `CONTRIBUTING.md` and `RELEASING.md` for setup, checks, and release flows.

## Project invariants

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

## Engineering priorities

Apply these priorities when designing, implementing, or reviewing any code
change, from new features to small edits. Make the supported path easy to
follow even if the next contributor or agent skips this file.

1. **Eliminate mistakes through architecture.** Give each piece of state
   one owner and each task one supported way to do it. Hide internals so
   incorrect imports fail. Derive repeated data from one source of truth.
   Delete superseded paths and dead code that others might copy. For
   development, CI, tests, and checks, strongly prefer built-in features
   and established, maintained tools or libraries over custom parsers,
   rewriters, or ad hoc checkers. Add root `devDependencies` as needed.
   Keep custom checks focused on repo-specific rules.
2. **Enforce constraints mechanically.** Use types to make invalid states
   unrepresentable. For mistakes that still compile and can be detected
   reliably, add a lint or CI check whose error names the file, type, or
   function to use instead. If violations are widespread, fail only on
   new ones.
3. **Test observable behavior.** Write tests that fail when the behavior
   breaks and pass when only the implementation changes. Fix or delete
   tests that don't.
4. **Write rules last.** Reserve prescriptive rules in documentation and
   agent instructions for judgment calls that code and automated checks
   cannot settle. Skipping a written rule triggers no failure.
