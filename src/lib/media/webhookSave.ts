/**
 * W3b: a webhook only saves the vendor's raw result on its attempt and answers.
 * The wait route or the every-minute timer finishes the job (files, then charge).
 */
import { sql } from '@/lib/db/client'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'
import type { AttemptRow } from './attempts'
import type { Vendor, VendorResult } from './vendors'

/** saved: on the live attempt · late: a replaced or abandoned attempt (never charged) · known: an older job · unmatched: alerted. */
export type WebhookSave = 'saved' | 'late' | 'known' | 'unmatched'

export async function saveWebhookResult(o: {
  vendor: Vendor
  attemptKey: string | null
  requestId: string
  state: VendorResult['state']
  result: unknown
}): Promise<WebhookSave> {
  const [a] = o.attemptKey
    ? await sql<AttemptRow[]>`select * from public.media_job_attempts where vendor = ${o.vendor} and idempotency_key = ${o.attemptKey}`
    : await sql<AttemptRow[]>`select * from public.media_job_attempts where vendor = ${o.vendor} and vendor_request_id = ${o.requestId}`
  // Trusted only after the signature passed, and only if the ids agree or the attempt is still waiting for its id.
  const waiting = a && !a.vendor_request_id && (a.status === 'submitting' || a.status === 'abandoned')
  if (!a || (a.vendor_request_id ? a.vendor_request_id !== o.requestId : !waiting)) {
    return (await knownJob(o.vendor, o.requestId)) ? 'known' : unmatched(o.vendor, o.requestId)
  }
  if (o.state !== 'pending') {
    await sql`
      update public.media_job_attempts
         set vendor_request_id = coalesce(vendor_request_id, ${o.requestId}),
             result = ${sql.json((o.result ?? null) as never)},
             result_state = ${o.state},
             result_at = coalesce(result_at, now())
       where hold_id = ${a.hold_id} and attempt_n = ${a.attempt_n} and result_state is distinct from 'success'
    `
  } else if (waiting) {
    await sql`
      update public.media_job_attempts set vendor_request_id = ${o.requestId}
       where hold_id = ${a.hold_id} and attempt_n = ${a.attempt_n} and vendor_request_id is null
    `
  }
  return a.status === 'submitting' || a.status === 'submitted' || a.status === 'succeeded' ? 'saved' : 'late'
}

/** Jobs from before attempt keys (v1.0.1, legacy holds): the timer, fal-drift or the app's poll finishes them. */
async function knownJob(vendor: Vendor, requestId: string): Promise<boolean> {
  const rows = await sql`
    select 1 from public.gateway_jobs where id = ${requestId} or fal_request_id = ${requestId}
    union all
    select 1 from public.media_jobs where vendor = ${vendor} and vendor_request_id = ${requestId}
    limit 1
  `
  return rows.length > 0
}

async function unmatched(vendor: Vendor, requestId: string): Promise<'unmatched'> {
  console.error(JSON.stringify({ severity: 'HIGH', condition: 'webhook-unmatched', vendor, requestId }))
  await sendOpsAlert(
    { severity: 'HIGH', condition: 'webhook-unmatched', id: `${vendor}-${requestId}`, text: `signed ${vendor} webhook for request ${requestId} matches no job` },
    { nowMs: Date.now(), store: alertStore(sql) }
  )
  return 'unmatched'
}
