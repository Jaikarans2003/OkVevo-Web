/**
 * W3b: the app's view of its media jobs. List (cursor, fresh links), wait
 * (`?wait=25`, finishes the job itself when a result is waiting) and the job
 * shape both return. Errors carry our code only, never a vendor name.
 */
import { sql } from '@/lib/db/client'
import { failedJobError } from './errors'
import type { MediaOutput } from './finish'
import { signMediaOutput } from './outputStorage'
import { checkJob, readTimerJob } from './timer'

export const MAX_WAIT_S = 25
export const WAITER_CAP = 8
export const LIST_LIMIT = 50
const READ_EVERY_MS = 2_000
const ASK_VENDOR_EVERY_MS = 10_000
const KEEP_DAYS = 90

export const jobRouteDeps = { sign: signMediaOutput, sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)) }

type JobRow = {
  id: string
  user_id: string
  model_id: string
  state: string
  client_ref: unknown
  outputs: MediaOutput[] | null
  error: { code?: string } | null
  held_credits: number | null
  settled_price_credits: number | null
  settled_at: Date | null
  created_at: Date
  updated_at: Date
  draft_until: string | null
}

async function readJob(uid: string, id: string): Promise<JobRow | null> {
  const [r] = await sql<JobRow[]>`
    select id, user_id, model_id, state, client_ref, outputs, error, held_credits, settled_price_credits, settled_at, created_at, updated_at,
           payload -> 'draft' ->> 'until' as draft_until
      from public.media_jobs where id = ${id} and user_id = ${uid}
  `
  return r ?? null
}

export async function jobView(r: JobRow) {
  const done = r.state === 'completed'
  const failed = r.state === 'failed'
  return {
    id: r.id,
    model: r.model_id,
    state: done ? 'completed' : failed ? 'failed' : 'running',
    client_ref: r.client_ref ?? null,
    credits: done ? (r.settled_price_credits ?? 0) : failed ? 0 : (r.held_credits ?? 0),
    outputs: done
      ? await Promise.all((r.outputs ?? []).map(async (o) => {
          const s = await jobRouteDeps.sign(o.path)
          return { url: s.signedUrl, expires_at: s.expiresAt, bytes: o.bytes }
        }))
      : [],
    available_until: done && r.settled_at ? new Date(r.settled_at.getTime() + KEEP_DAYS * 864e5).toISOString() : null,
    // A draft: until when it can still be finished in full quality.
    ...(done && r.draft_until ? { draft_until: r.draft_until } : {}),
    error: failed ? failedJobError(r.error?.code) : null,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  }
}

// The cursor keeps the database's own timestamp text (sent as text): a JS Date drops microseconds and would repeat rows.
const encodeCursor = (r: JobRow & { cursor_at: string }) => Buffer.from(`${r.cursor_at}|${r.id}`).toString('base64url')
function decodeCursor(after: string | null): { at: string; id: string } | null {
  if (!after) return null
  const [at, id] = Buffer.from(after, 'base64url').toString().split('|')
  return at && id && !Number.isNaN(Date.parse(at)) ? { at, id } : null
}

/** Jobs changed after the cursor, oldest change first; `next` resumes from the last one. */
export async function listJobs(uid: string, after: string | null, limit = LIST_LIMIT) {
  const n = Math.min(Math.max(Math.trunc(limit) || LIST_LIMIT, 1), LIST_LIMIT)
  const c = decodeCursor(after)
  const rows = await sql<(JobRow & { cursor_at: string })[]>`
    select id, user_id, model_id, state, client_ref, outputs, error, held_credits, settled_price_credits, settled_at, created_at, updated_at,
           payload -> 'draft' ->> 'until' as draft_until, updated_at::text as cursor_at
      from public.media_jobs
     where user_id = ${uid}
       -- A change still committing can carry an older updated_at; stay behind it so the cursor never skips one.
       and updated_at < now() - interval '5 seconds'
       and (${c === null} or (updated_at, id) > (${c?.at ?? null}::text::timestamptz, ${c?.id ?? ''}))
     order by updated_at, id
     limit ${n}
  `
  return { jobs: await Promise.all(rows.map(jobView)), next: rows.length === n ? encodeCursor(rows.at(-1)!) : null }
}

let waiting = 0

/** One job; with `waitS`, holds the call until it finishes or the wait ends. Null when not this user's job. */
export async function waitJob(uid: string, id: string, waitS: number) {
  const first = await readJob(uid, id)
  if (!first) return null
  const wait = Math.min(Math.max(Math.trunc(waitS) || 0, 0), MAX_WAIT_S)
  const open = (r: JobRow) => r.state !== 'completed' && r.state !== 'failed'
  if (!open(first) || wait === 0) return { ...(await jobView(first)), ...(open(first) ? { poll_after_s: 5 } : {}) }
  if (waiting >= WAITER_CAP) return { ...(await jobView(first)), poll_after_s: 5 }
  waiting += 1
  try {
    const deadline = Date.now() + wait * 1000
    let row = first
    for (;;) {
      const claimed = await sql`
        update public.media_jobs set last_checked_at = now()
         where id = ${id} and state in ('queued', 'running', 'finalizing')
           and (last_checked_at is null or last_checked_at < now() - ${`${ASK_VENDOR_EVERY_MS} milliseconds`}::interval)
        returning 1
      `
      if (claimed.length > 0) {
        const job = await readTimerJob(id)
        if (job) await checkJob(job)
      }
      row = (await readJob(uid, id)) ?? row
      if (!open(row)) return jobView(row)
      if (Date.now() + READ_EVERY_MS > deadline) return { ...(await jobView(row)), poll_after_s: 2 }
      await jobRouteDeps.sleep(READ_EVERY_MS)
    }
  } finally {
    waiting -= 1
  }
}
