/**
 * Two concurrent claims → exactly one winner (Decision 6).
 * Run: npm run test:ledger (needs local supabase).
 */
process.env.OKVEVO_ENV ??= 'local'
process.env.NODE_ENV ??= 'development'

import assert from 'node:assert/strict'

import { sql } from '@/lib/db/client'
import {
  claimMediaSyncLease,
  MEDIA_SYNC_LEASE_ID,
  releaseMediaSyncLease,
} from './syncLease.ts'

await releaseMediaSyncLease()

const [a, b] = await Promise.all([
  claimMediaSyncLease(60_000),
  claimMediaSyncLease(60_000),
])

const winners = [a, b].filter(Boolean)
assert.equal(winners.length, 1, 'exactly one concurrent claim wins')
assert.equal(winners[0]!.id, MEDIA_SYNC_LEASE_ID)

const again = await claimMediaSyncLease(60_000)
assert.equal(again, null, 'held lease → second claim is no-op')

await releaseMediaSyncLease()
const after = await claimMediaSyncLease(1_000)
assert.ok(after, 'released lease can be claimed again')
await releaseMediaSyncLease()

await sql.end({ timeout: 1 })
console.log('syncLease.ledgercheck: ok')
