# @deerdaily/bot-api

Run the official native Telegram Bot API server with Node 22+ or Deno 2.9+. The
first public package release is pending; these commands become available after
publication.

## CLI

Node.js:

```sh
npx @deerdaily/bot-api --api-id ... --api-hash ... --local
npx @deerdaily/bot-api --help
```

Deno (minimal permissions verified with `--no-prompt` in CI):

```sh
deno run --allow-read --allow-env --allow-run npm:@deerdaily/bot-api --api-id ... --api-hash ... --local
deno run --allow-read --allow-env --allow-run npm:@deerdaily/bot-api --help
```

The CLI passes every argument unchanged to the server. Consult the
[upstream documentation](https://github.com/tdlib/telegram-bot-api#usage) for
flags.

## Programmatic API

Import `startBotApiServer` from `@deerdaily/bot-api` (Node.js) or
`npm:@deerdaily/bot-api` (Deno). In Deno, `ready()` also requires `--allow-net`
for the server's loopback host/port (verified with `--no-prompt` in CI):

```sh
deno run --allow-read --allow-env --allow-run --allow-net=127.0.0.1:8081 your-app.ts
```

Set `TELEGRAM_BOT_API_BINARY` to use an existing server executable.

See the [repository README](https://github.com/DeerDaily/prebuilt-tg-bot-api)
for supported platforms and deployment guidance.
