/**
 * Tests refuse non-local databases.
 * Run: npx tsx src/lib/db/localOnly.selfcheck.ts
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

import { assertLocalDatabaseUrl, isLocalDatabaseUrl, isTestEntry } from './localOnly.ts'

assert.equal(isLocalDatabaseUrl('postgresql://postgres:postgres@127.0.0.1:54322/postgres'), true)
assert.equal(isLocalDatabaseUrl('postgresql://u:p@localhost:5432/db'), true)
assert.equal(isLocalDatabaseUrl(undefined), true)
assert.equal(isLocalDatabaseUrl('postgresql://u:p@aws-0-region.pooler.supabase.com:6543/postgres'), false)
assert.equal(isLocalDatabaseUrl('not a url'), false)
assert.throws(() => assertLocalDatabaseUrl('postgresql://u:p@db.example.com/x'), /non-local database/)
assert.equal(isTestEntry('/repo/src/lib/media/mediaSettle.ledgercheck.ts'), true)
assert.equal(isTestEntry('/repo/node_modules/next/dist/bin/next'), false)

// End to end: a ledger check with a remote URL in the env dies before any query.
const remote = 'postgresql://u:p@db.invalid.example:5432/postgres'
const ledger = spawnSync('npx', ['tsx', 'src/lib/media/mediaSettle.ledgercheck.ts'], {
  env: { ...process.env, DATABASE_URL: remote },
  encoding: 'utf8',
})
assert.notEqual(ledger.status, 0)
assert.match(ledger.stderr, /non-local database/)
assert.doesNotMatch(ledger.stderr + ledger.stdout, /u:p@db\.invalid/, 'never prints the URL')
const runner = spawnSync('node', ['scripts/test-ledger.mjs'], { env: { ...process.env, DATABASE_URL: remote }, encoding: 'utf8' })
assert.equal(runner.status, 1)
assert.match(runner.stderr, /non-local database/)

console.log('localOnly.selfcheck: ok')
