# Telegram Bot API, without a C++ toolchain

Run the unmodified
[official Telegram Bot API server](https://github.com/tdlib/telegram-bot-api)
with Node.js or Deno. The launcher selects a prebuilt native binary for your
platform and lets you run it from the command line or manage it from TypeScript
or JavaScript.

The first public package release is pending. The registry commands below become
available after publication.

## Run

With Node 22 or newer:

```sh
npx @deerdaily/bot-api --api-id ... --api-hash ... --local
```

With Deno 2.9 or newer (`--no-prompt` verified in CI; no `--allow-net` required for the CLI):

```sh
deno run --allow-read --allow-env --allow-run npm:@deerdaily/bot-api --api-id ... --api-hash ... --local
```

Replace `...` with your Telegram API ID and hash. Pass `--help` to see the
server's options, or consult the
[upstream usage guide](https://github.com/tdlib/telegram-bot-api#usage).

The CLI forwards arguments unchanged, inherits stdin/stdout/stderr and the
environment, and returns the server's exit code. On Linux and macOS the server
runs in its own process group and the launcher relays each signal exactly once
(SIGINT, SIGTERM, SIGQUIT, SIGHUP, SIGUSR1, SIGUSR2), so Ctrl+C starts
upstream's graceful shutdown and a second Ctrl+C forces an immediate exit, just
as when running the server directly. On Windows, the console delivers Ctrl+C to
the server itself; the launcher terminates it only if it is still running five
seconds later.

## Programmatic API

Install `@deerdaily/bot-api` with npm (or import via `npm:@deerdaily/bot-api`
in Deno):

```ts
// Node.js:
import { startBotApiServer } from "@deerdaily/bot-api";
// Deno:
// import { startBotApiServer } from "npm:@deerdaily/bot-api";

const server = startBotApiServer({
  apiId: 12345,
  apiHash: "your-api-hash",
  port: 8081,
  local: true,
  dir: "./bot-api-data",
});

try {
  await server.ready();
  console.log(`Server process: ${server.pid}`);
  // Run your application while the server is alive.
} finally {
  await server.stop();
}
```

With Deno, `ready()` additionally requires `--allow-net` for the configured
readiness host/port (verified with `--no-prompt` in CI):

```sh
deno run --allow-read --allow-env --allow-run --allow-net=127.0.0.1:8081 your-app.ts
```

The API also accepts `host` (default `127.0.0.1`), `tempDir`, extra `args`,
`readyTimeoutMs` (30 seconds), and `stopTimeoutMs` (5 seconds). The default port
is `8081`. `startBotApiServer()` throws a `RangeError` if `args` includes host
or port flags (`--http-port`, `-p`, or `--http-ip-address`); use `host` and
`port` instead so readiness probing targets the same listener.

`ready()` sends `GET http://<host>:<port>/` until the server returns Bot API's
expected HTTP `404` JSON response (`{ ok: false, error_code: 404 }`), rejecting
unrelated HTTP servers and silent TCP listeners. It does not check Telegram
authentication or upstream connectivity. `stop()` is idempotent and escalates to
SIGKILL; on Windows it terminates immediately. A readiness timeout leaves
shutdown to the caller; always use `finally`.

The API does not install signal handlers, so your application keeps its own
SIGINT/SIGTERM behavior. Call `stop()` from your shutdown path. If your
application exits normally without doing so, Linux/macOS send the server
SIGTERM so it can finish shutting down by itself (an uncaught termination signal
such as a supervisor `SIGTERM` to your application PID alone does not trigger
this hook, so call `stop()` from your signal handler). Windows maps this request
to forced termination and cannot provide the same graceful-shutdown guarantee.
`pid` is `undefined` only if the process could not be started.

## Supported platforms

The launcher automatically selects a platform package under `@deerdaily/`. Keep
optional dependencies enabled when installing.

| Package suffix         | Native server              |
| ---------------------- | -------------------------- |
| `bot-api-linux-x64`    | Linux x64 (glibc & musl)   |
| `bot-api-linux-arm64`  | Linux arm64 (glibc & musl) |
| `bot-api-darwin-arm64` | macOS 15+ Apple Silicon    |
| `bot-api-win32-x64`    | Windows x64                |

Linux servers use fully static musl builds even on glibc hosts, avoiding a
minimum glibc version for the server. DNS behavior and memory/performance
characteristics can differ from glibc. The Node.js or Deno runtime still has its own OS requirements. OpenSSL and zlib
are static on macOS and Windows; system OS libraries remain necessary.

The launcher uses the package manager's cache, with no install scripts, custom
downloader, or persistent binary cache of its own.

Intel macOS, macOS 13/14, Windows arm64, and other unlisted targets are
unsupported by these packages. Use a compatible custom binary on an unsupported
platform.

## Existing binaries and offline use

Set `TELEGRAM_BOT_API_BINARY` to use an existing server executable:

```sh
TELEGRAM_BOT_API_BINARY=/opt/telegram-bot-api npx @deerdaily/bot-api --help
```

The override skips platform detection and executable resolution. It is a single
executable path, never a shell command, and works with both the CLI and API.

The override does not remove the launcher's optional platform binary
dependencies from the package graph. Before going offline, install or cache npm
dependencies beforehand.

## Deployment considerations

- **HTTPS trust:** the server loads CA roots from fixed system locations:
  `/etc/ssl/cert.pem` and `/etc/ssl/certs` on Linux and macOS, and the OS
  certificate store on Windows. Minimal images and private CAs need roots
  installed there. Do not assume `SSL_CERT_FILE` redirects the pinned TDLib
  certificate loader, or disable certificate verification to work around missing
  roots. Successful startup does not prove HTTPS webhooks work.
- **macOS signing:** macOS binaries are ad-hoc signed, not Apple-notarized. If a
  browser download is quarantined, inspect its origin, then use
  `xattr -d com.apple.quarantine /path/to/telegram-bot-api`. Ad-hoc signing
  alone does not remove Gatekeeper quarantine, and organizational security
  policy can still block execution.
- **Updates:** statically linked libraries are part of the server binary. OS
  library updates cannot replace them; upgrade the binary package through a
  launcher release to adopt fixes.
- **Production use:** sustained-load behavior and site-specific DNS
  compatibility are not yet established by the test suite. Validate your
  deployment, and preserve logs and the exact version/build identity for
  diagnostics. The stripped packages do not include debug symbols.

## Versions

The launcher and native server are versioned separately. Each launcher release
pins an exact binary package version; launcher-only updates can reuse cached
binaries. Native rebuilds of the same Bot API release use versions such as
`10.3.0-build.N`. Pass `--version` to print the server's Bot API version.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, checks, and build
guidance. Maintainer follow-ups are tracked in [KIV.md](KIV.md); release
procedures are in [RELEASING.md](RELEASING.md).

## License

The launcher is [MIT licensed](LICENSE). The server is Boost-licensed and
contains third-party dependencies; see the
[bundled notices](licenses/README.md).
