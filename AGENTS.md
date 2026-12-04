Run `npx hono --help` first, and use the CLI instead of a dev server.

## Railway environment variable sync

- Never sync the local `TRIGGER_SECRET_KEY` to Railway, including bulk `.env` uploads or environment-variable synchronization. It is a development key and must not overwrite Railway's production value.
- Preserve Railway's existing `TRIGGER_SECRET_KEY`; do not delete, unset, or replace it during syncs. If a sync operation cannot exclude this variable, do not run the bulk sync—sync the other variables individually.

## Drizzle schema changes

- For Drizzle-managed schema changes, do not generate or apply migration files. Use `npm run db:push` (`drizzle-kit push`) with the direct `DATABASE_URL_UNPOOLED` connection.
- `drizzle-kit push --verbose` prints SQL and then applies it; it is not a dry run. Never use `--force` to bypass data-loss prompts.
- Keep `tablesFilter` in `drizzle.config.ts` limited to the tables this schema owns; do not let a push drop tables managed elsewhere.
