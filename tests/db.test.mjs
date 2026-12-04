import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core'
import { channelIdentifiers } from '../src/db/schema.ts'

test('defines channel identifiers with Telegram-only platform and unique channel identity', () => {
  const table = getTableConfig(channelIdentifiers)

  assert.equal(table.name, 'channel_identifiers')
  assert.deepEqual(
    table.columns.map((column) => [column.name, column.getSQLType()]),
    [
      ['id', 'uuid'],
      ['platform', 'text'],
      ['external_user_id', 'text'],
      ['clerk_user_id', 'text'],
      ['linked_at', 'timestamp with time zone'],
    ],
  )

  const platformCheck = table.checks.find(
    (constraint) =>
      constraint.name === 'channel_identifiers_platform_check',
  )
  assert.ok(platformCheck)
  assert.match(
    new PgDialect().sqlToQuery(platformCheck.value).sql,
    /"platform" = 'telegram'/,
  )

  const channelIndex = table.indexes.find(
    (index) =>
      index.config.name ===
      'channel_identifiers_platform_external_user_id_uidx',
  )
  assert.ok(channelIndex)
  assert.equal(channelIndex.config.unique, true)
  assert.deepEqual(
    channelIndex.config.columns.map((column) => column.name),
    ['platform', 'external_user_id'],
  )
})
