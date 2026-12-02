# @deerdaily/bot-api

Run the official native Telegram Bot API server with Node 22+. The first public
package release is pending; these commands become available after publication.

```sh
npx @deerdaily/bot-api --api-id ... --api-hash ... --local
npx @deerdaily/bot-api --help
```

The CLI passes every argument unchanged to the server. Consult the
[upstream documentation](https://github.com/tdlib/telegram-bot-api#usage) for
flags.

For programmatic use, import `startBotApiServer` from `@deerdaily/bot-api/api`.
Set `TELEGRAM_BOT_API_BINARY` to use an existing server executable.

See the [repository README](https://github.com/KnightNiwrem/prebuilt-tg-bot-api)
for supported platforms and deployment guidance.
