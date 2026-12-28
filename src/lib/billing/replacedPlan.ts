/**
 * The plan a customer left must not be charged again: Razorpay is told to end it once the new plan is
 * confirmed. When that fails there is an alert, and the daily credit timer tries again.
 */
import Razorpay from 'razorpay'

import { RAZORPAY_CONFIG } from '@/config/razorpay'
import { razorpayErrorDescription } from '@/lib/billing/userSoT'
import { sql } from '@/lib/db/client'
import { getRazorpaySubscription, upsertRazorpaySubscription } from '@/lib/db/wallet'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'

const ENDED = ['cancelled', 'completed']

export async function cancelReplacedPlan(o: {
  oldSubId: string
  newSubId: string
  billingAccountId: string | null
  willCancelAt: Date
  /** The wallet runs on the new plan already. False: a smaller plan waits for the end of the paid month. */
  moved: boolean
}): Promise<'cancelled' | 'already' | 'failed'> {
  const old = await getRazorpaySubscription(sql, o.oldSubId)
  if (old?.cancelAtCycleEnd || ENDED.includes(String(old?.status))) return 'already'
  try {
    const { subscriptions } = new Razorpay({ key_id: RAZORPAY_CONFIG.keyId, key_secret: RAZORPAY_CONFIG.keySecret })
    try {
      await subscriptions.cancel(o.oldSubId, 1)
    } catch (err) {
      // Razorpay refuses "at the end of the cycle" when no cycle runs (failed renewal) and in the last cycle (yearly).
      // Once the wallet runs on the new plan, ending the old one now takes nothing away.
      if (o.moved) await subscriptions.cancel(o.oldSubId, false)
      // The last cycle ends by itself, and the paid month must not be cut short.
      else if (!/final cycle/i.test(razorpayErrorDescription(err))) throw err
    }
  } catch (err) {
    console.error(`old plan ${o.oldSubId} not cancelled:`, err)
    await sendOpsAlert(
      { severity: 'HIGH', condition: 'old-plan-not-cancelled', id: o.oldSubId, text: `replaced by ${o.newSubId}, but Razorpay did not cancel it: the customer may pay for both plans. The daily timer tries again; or cancel it in Razorpay` },
      { nowMs: Date.now(), store: alertStore(sql) }
    )
    return 'failed'
  }
  await upsertRazorpaySubscription(sql, o.oldSubId, o.billingAccountId, {
    cancelAtCycleEnd: true,
    cancelledAt: new Date(),
    beingReplacedBy: o.newSubId,
    willCancelAt: o.willCancelAt,
  })
  return 'cancelled'
}

/** Old plans that are still to be cancelled, because Razorpay failed the first time. */
export async function listUncancelledReplacedPlans(): Promise<Parameters<typeof cancelReplacedPlan>[0][]> {
  const rows = await sql`
    select distinct on (o.id) o.id as old_id, n.id as new_id, b.id as account_id, b.current_period_end,
           b.razorpay_subscription_id is distinct from o.id as moved
      from razorpay_subscriptions n
      join razorpay_subscriptions o on o.id = n.replacing_subscription_id
      join billing_accounts b on b.id = n.billing_account_id
     where case when b.razorpay_subscription_id = o.id then b.has_scheduled_changes
                -- The wallet may have moved on once more since (a second upgrade).
                else b.razorpay_subscription_id = n.id or n.activated_at is not null end
       and o.cancel_at_cycle_end is not true and coalesce(o.status, '') <> all(${ENDED})
     order by o.id, moved desc
  `
  return rows.map((r) => ({
    oldSubId: String(r.old_id),
    newSubId: String(r.new_id),
    billingAccountId: String(r.account_id),
    willCancelAt: !r.moved && r.current_period_end instanceof Date ? r.current_period_end : new Date(),
    moved: r.moved === true,
  }))
}
