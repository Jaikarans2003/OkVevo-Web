/**
 * At-least-once Razorpay delivery: claim x-razorpay-event-id once.
 */
import type { Sql } from 'postgres'

import { sql as defaultSql } from '@/lib/db/client'

type Db = Sql | typeof defaultSql

/** Longer than any handler may run. */
const BROKE_OFF = '5 minutes'

/**
 * mine: handle it now, also when an earlier try broke off half-way. done: it was fully handled.
 * busy: another try may still be running, so Razorpay must come back later.
 */
export async function claimWebhookEventId(
  eventId: string,
  eventType: string | null,
  db: Db = defaultSql
): Promise<'mine' | 'done' | 'busy'> {
  const claimed = await db`
    insert into razorpay_webhook_events as e (event_id, event_type)
    values (${eventId}, ${eventType})
    on conflict (event_id) do update set received_at = now()
      where e.finished_at is null and e.received_at < now() - ${BROKE_OFF}::interval
    returning event_id
  `
  if (claimed.length > 0) return 'mine'
  const [seen] = await db`select finished_at from razorpay_webhook_events where event_id = ${eventId}`
  return seen?.finished_at ? 'done' : 'busy'
}

export async function finishWebhookEventId(eventId: string, db: Db = defaultSql): Promise<void> {
  await db`update razorpay_webhook_events set finished_at = now() where event_id = ${eventId}`
}

/** Allow Razorpay to retry after an answer that was not 200. */
export async function releaseWebhookEventId(
  eventId: string,
  db: Db = defaultSql
): Promise<void> {
  await db`delete from razorpay_webhook_events where event_id = ${eventId}`
}
