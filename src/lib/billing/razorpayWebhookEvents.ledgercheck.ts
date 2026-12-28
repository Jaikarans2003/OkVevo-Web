/**
 * Run against local Postgres:
 * DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres \
 *   npx tsx src/lib/billing/razorpayWebhookEvents.selfcheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'

const { sql } = await import('@/lib/db/client')
const { claimWebhookEventId, finishWebhookEventId, releaseWebhookEventId } = await import(
  '@/lib/billing/razorpayWebhookEvents'
)

const id = `evt-selfcheck-${Date.now()}`
const claim = () => claimWebhookEventId(id, 'subscription.charged')
assert.deepEqual([await claim(), await claim()], ['mine', 'busy'])
await releaseWebhookEventId(id)
assert.equal(await claim(), 'mine')
await sql`update razorpay_webhook_events set received_at = now() - interval '6 minutes' where event_id = ${id}`
assert.deepEqual((await Promise.all([claim(), claim()])).sort(), ['busy', 'mine'], 'one of two takes up a broken-off message')
await finishWebhookEventId(id)
await sql`update razorpay_webhook_events set received_at = now() - interval '6 minutes' where event_id = ${id}`
assert.equal(await claim(), 'done')
await releaseWebhookEventId(id)
console.log('razorpayWebhookEvents.selfcheck: ok')
await sql.end({ timeout: 1 })
