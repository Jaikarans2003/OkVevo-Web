/**
 * Concurrent finalizing claim → one winner; settlement unique on run_id.
 * Run: OKVEVO_ENV=local npx tsx src/lib/media/jobs.ledgercheck.ts
 */
import assert from 'node:assert/strict'

import { sql } from '@/lib/db/client'
import { ensureUserAndBilling, getBillingByUserId } from '@/lib/db/wallet'
import {
  claimMediaJobFinalizing,
  insertMediaSettlement,
  markMediaJobTerminal,
} from './jobs'

process.env.OKVEVO_ENV ??= 'local'

const uid = `media-job-${Date.now()}`
const runId = `${uid}-run`
const jobId = `${uid}-job`

await ensureUserAndBilling(sql, uid)
const billing = await getBillingByUserId(sql, uid)
assert.ok(billing?.id)

await sql`
  insert into public.media_models (id, display_name, type, kind, status)
  values ('ledgercheck-model', 'Ledgercheck', 'image', 'model', 'active')
  on conflict (id) do nothing
`

await sql`
  insert into public.media_jobs (
    id, run_id, user_id, billing_account_id, model_id, state, vendor
  ) values (
    ${jobId}, ${runId}, ${uid}, ${billing.id}::uuid, 'ledgercheck-model', 'running', 'fal'
  )
`

const [a, b] = await Promise.all([
  claimMediaJobFinalizing(jobId),
  claimMediaJobFinalizing(jobId),
])
const winners = [a, b].filter(Boolean)
assert.equal(winners.length, 1, 'exactly one finalizing claim wins')

const first = await insertMediaSettlement({
  runId,
  jobId,
  credits: 100,
  falUsd: 0.05,
  kind: 'exact',
})
const second = await insertMediaSettlement({
  runId,
  jobId,
  credits: 999,
  falUsd: 9,
  kind: 'dup',
})
assert.equal(first, true)
assert.equal(second, false, 'second settlement must no-op (no double charge)')

const rows = await sql`
  select credits from public.media_settlements where run_id = ${runId}
`
assert.equal(Number(rows[0]?.credits), 100)

await markMediaJobTerminal(jobId, 'completed', 100, 'final')
const job = await sql`select state, settled_price_credits from public.media_jobs where id = ${jobId}`
assert.equal(job[0]?.state, 'completed')
assert.equal(Number(job[0]?.settled_price_credits), 100)

await sql`delete from public.media_settlements where run_id = ${runId}`
await sql`delete from public.media_jobs where id = ${jobId}`
await sql`delete from public.media_models where id = 'ledgercheck-model'`

await sql.end({ timeout: 1 })
console.log('jobs.ledgercheck: ok')
