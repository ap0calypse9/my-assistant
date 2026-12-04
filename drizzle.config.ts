import { config } from 'dotenv'
import { defineConfig } from 'drizzle-kit'

config({ path: ['.env.local', '.env'], quiet: true })

const connectionString = process.env.DATABASE_URL_UNPOOLED
if (!connectionString) {
  throw new Error('DATABASE_URL_UNPOOLED is required for Drizzle schema pushes')
}

export default defineConfig({
  schema: './src/db/schema.ts',
  dialect: 'postgresql',
  tablesFilter: ['channel_identifiers'],
  dbCredentials: { url: connectionString },
})
