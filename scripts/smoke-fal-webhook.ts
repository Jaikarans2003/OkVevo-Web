/**
 * Live Fal signed-webhook smoke against testing App Hosting.
 * Requires FAL_KEY, DATABASE_URL, NEXT_PUBLIC_SITE_URL.
 * Run: npx tsx scripts/smoke-fal-webhook.ts
 */
import assert from 'node:assert/strict'

import postgres from 'postgres'

import { falQueueGet, getEndpointPricing, submitFalQueue } from '../src/lib/fal/client'
import { ensureUserAndBilling, getBillingByUserId } from '../src/lib/db/wallet'

const endpoint = 'fal-ai/flux-2/klein/9b'
const pricing = await getEndpointPricing(endpoint)
console.log('pricing', pricing ? { unit: pricing.unit, unitPrice: pricing.unitPrice } : null)
assert.ok(pricing && pricing.unitPrice > 0 && pricing.unitPrice < 1, 'refuse expensive endpoint')

const dbUrl = process.env.DATABASE_URL
assert.ok(dbUrl)
const sql = postgres(dbUrl, { max: 1, connect_timeout: 30, prepare: false })
const uid = `fal-wh-smoke-${Date.now()}`
const runId = `${uid}-run`
const jobId = `${uid}-job`
const modelId = 'flux-2-klein-9b'
try {
  await ensureUserAndBilling(sql, uid)
  const billing = await getBillingByUserId(sql, uid)
  assert.ok(billing?.id)
  await sql`
    insert into public.media_models (id, display_name, type, kind, status)
    values (${modelId}, 'Flux Klein 9B', 'image', 'model', 'active')
    on conflict (id) do nothing
  `

  // Pre-create the media_jobs row so a fast webhook cannot miss the lookup.
  // vendor_request_id filled immediately after accept.
  const submitted = await submitFalQueue(endpoint, {
    prompt: 'OkVevo fal webhook smoke — solid charcoal square, no text',
    image_size: 'square_hd',
    num_images: 1,
  })
  console.log('fal_request_id_len', submitted.request_id.length)
  await sql`
    insert into public.media_jobs (
      id, run_id, user_id, billing_account_id, model_id, state,
      vendor, vendor_request_id, held_credits, approved_credits, payload
    ) values (
      ${jobId}, ${runId}, ${uid}, ${billing.id}::uuid, ${modelId}, 'running',
      'fal', ${submitted.request_id}, 1, 1,
      ${JSON.stringify({ status_url: submitted.status_url })}::jsonb
    )
  `

  let falStatus = 'UNKNOWN'
  for (let i = 0; i < 60; i++) {
    const res = await falQueueGet(submitted.status_url)
    falStatus = String((res.json as { status?: string } | null)?.status ?? 'UNKNOWN').toUpperCase()
    console.log(`poll_${i}`, falStatus)
    if (['COMPLETED', 'OK', 'FAILED', 'ERROR'].includes(falStatus)) break
    await new Promise((r) => setTimeout(r, 4000))
  }

  for (let i = 0; i < 20; i++) {
    const rows = await sql`select state, settled_price_credits from public.media_jobs where id = ${jobId}`
    console.log(`job_poll_${i}`, JSON.stringify(rows[0]))
    if (rows[0]?.state === 'completed' || rows[0]?.state === 'failed') {
      console.log('e2e_fal_webhook_settle=ok')
      await sql`delete from public.media_settlements where run_id = ${runId}`
      await sql`delete from public.media_jobs where id = ${jobId}`
      process.exit(0)
    }
    await new Promise((r) => setTimeout(r, 3000))
  }
  console.log('e2e_fal_webhook_settle=missed falStatus=', falStatus)
  await sql`delete from public.media_settlements where run_id = ${runId}`
  await sql`delete from public.media_jobs where id = ${jobId}`
  process.exit(2)
} finally {
  await sql.end({ timeout: 2 })
}
