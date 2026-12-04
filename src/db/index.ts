import { config } from 'dotenv'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import * as schema from './schema.js'

config({ path: ['.env.local', '.env'], quiet: true })

let pool: Pool | undefined
let database: NodePgDatabase<typeof schema> | undefined

export const getPostgresPool = () => {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    throw new Error('DATABASE_URL is not configured')
  }

  pool ??= new Pool({ connectionString, max: 5 })
  return pool
}

export const getDatabase = () => {
  database ??= drizzle(getPostgresPool(), { schema })
  return database
}
