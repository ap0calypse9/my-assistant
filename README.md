```
npm install
npm run dev
```

```
open http://localhost:3000
```

## Telegram conversation history

Apply the schema migration using the direct Neon connection string:

```sh
npm run db:migrate:telegram-history
```

The script reads `DATABASE_URL_UNPOOLED` from `.env` and does not print the connection string. Configure `TELEGRAM_HISTORY_LIMIT` (default `10`) and `TELEGRAM_HISTORY_CHAR_BUDGET` (default `6000`) on the app host if you want to override the memory limits.

## Neon channel identities

Drizzle ORM uses the existing `pg` connection pool for application queries. Its schema is in `src/db/schema.ts`; Drizzle Kit reads `.env.local` or `.env` and uses `DATABASE_URL_UNPOOLED` for schema pushes. Keep `DATABASE_URL` pooled for runtime requests.

The `channel_identifiers` table maps a Telegram `external_user_id` to a Clerk `clerk_user_id`. `platform` is text constrained to `telegram`, and a unique index on `(platform, external_user_id)` prevents one Telegram account from being linked to multiple Clerk users. Multiple channel identifiers may map to a Clerk user. `linked_at` is recorded in UTC as a timezone-aware timestamp.

Use `npm run db:push` to sync this Drizzle schema to Neon. The Drizzle config filters pushes to `channel_identifiers`, so unrelated tables such as `telegram_messages` are not modified. `npm run db:push -- --verbose` prints SQL before applying it; it is not a dry run. Pushes use the direct `DATABASE_URL_UNPOOLED` connection. This schema is only the persistence layer: the Telegram webhook still needs an authenticated account-linking flow and an identity lookup before conversations are scoped to Clerk users. The table alone does not authenticate Telegram requests.

## Telegram web lookups

The Telegram assistant can search for current information and read public pages users link to. Add `FIRECRAWL_API_KEY` to the Railway service's environment variables and to your local, git-ignored `.env` file. The bot limits each reply to two web lookups and sends no more than 8,000 scraped characters to Gemini. If the key is missing or a lookup fails, it answers without web results and briefly notes that it could not verify the information.

## Daytona sandbox smoke test

Create a Daytona API key at [the Daytona dashboard](https://app.daytona.com/dashboard/keys), then set `DAYTONA_API_KEY` in your shell or local, git-ignored `.env` file. The bot uses the `@daytona/sdk` v0 compatibility namespace to call the Daytona v0 platform; it does not use the v2 API. Set `DAYTONA_TARGET` to override the region; it defaults to `us`. The smoke test creates a TypeScript sandbox in that region, runs `Hello World`, prints the captured output, and deletes the sandbox. It requires Node.js 22.15 or newer.

```sh
npm run daytona:hello-world
```

## Telegram file handling and signature stamps

Set `ALLOWED_TELEGRAM_USER_IDS` to a comma-separated list of Telegram numeric user IDs. This is required; the webhook ignores users not on the list and fails closed if the setting is missing or invalid. Configure it both in Railway's service variables and in the local, git-ignored `.env` file.

The bot accepts supported documents and photos up to 10 MB in private chats. For desktop edits, configure `DAYTONA_API_KEY` in Railway and local `.env`; each edit runs in an ephemeral, network-blocked sandbox. The bot returns an output file only after the desktop tool exports it from `workspace/output`.

### Personal signatures

Configure `DAYTONA_API_KEY` in Railway and local `.env`, and create the persistent Daytona Volume `telegram-bot-files` in the same Daytona organization. Each ephemeral v0 sandbox looks up that existing volume by name; it does not create one. Signature operations mount only the sender's `users/<telegram_user_id>` subpath at `/mnt/bot-files`. The signing audit log is kept at the volume root. `DAYTONA_TARGET` selects the sandbox region and defaults to `us`. No signature image, signer name, or confirmation record is stored in Neon.

Send a JPEG, PNG, BMP, GIF, or TIFF image with a caption such as `/setsignature Jane Doe` to save your own signature. Use `/mysignature` to review it and `/deletesignature` to remove it. Image processing occurs in a network-blocked, auto-deleting Daytona sandbox; only the processed PNG and signer metadata are written to the persistent Volume. The Telegram upload is capped at 10 MB. On processing failure, logs contain only safe diagnostics (reason, stage, error name/code, MIME type, and byte count)—never image contents or exception messages.

To sign a PDF, send it with a caption such as `Sign page 2`. The bot checks the selected page for AcroForm signature, name, and date widgets, then for printed signature labels and nearby rules. It also detects name/date blanks written as underscores and accounts for transformed PDF drawing paths when locating signature rules. On detected rules, the signature stamp fills about 30% of the page width (bounded by the field width), with its lower edge just above the rule. When matching name/date fields are present, the signer name and UTC signing date are filled in. PDF contents are processed locally and are never sent to an AI service. If no signature field can be identified, it uses the position in the caption, or bottom-right by default, so the signing flow still works. To deliberately use a page corner instead, include the word `corner`, for example `Sign page 2 at bottom-right corner`. Before signing, the bot shows the selected target and waits for `/confirm <id>`; `/cancel <id>` cancels the request. The visible stamp includes the signer name and UTC date/time. This is a visible image stamp, not a cryptographic signature. A short JSONL audit entry contains only the Telegram user ID, output filename, timestamp, and output SHA-256 hash.

Pending confirmations are correlated by Inngest and do not require a Neon table. To remove the previous signature configuration, delete `SIGNATURE_PNG_BASE64` and `SIGNATURE_SIGNER_NAME` from your local `.env` and the Railway service variables. If the previous migration was applied, remove its table from Neon with:

```sql
DROP TABLE IF EXISTS telegram_pending_signatures;
```

Keep the `telegram_messages` table and `ALLOWED_TELEGRAM_USER_IDS`; the latter continues to protect every Telegram command.
