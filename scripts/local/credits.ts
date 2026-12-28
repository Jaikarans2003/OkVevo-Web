/** Test credits for the local test person: a Pro plan with its credits, and 10,000 extra. Every start fills it up again. */
import { SUBSCRIPTION_PLANS } from '@/config/razorpay'
import { sql } from '@/lib/db/client'
import { ensureUserAndBilling, getBillingByUserId, updateBillingByUserId } from '@/lib/db/wallet'
import { grantCredits } from '@/lib/gateway/debit'

const [uid, email] = process.argv.slice(2) as [string, string]
const { name, creditsIncluded } = SUBSCRIPTION_PLANS.pro
const currentPeriodEnd = new Date(Date.now() + 30 * 864e5)
await ensureUserAndBilling(sql, uid)
await sql`update public.users set email = ${email} where id = ${uid}`
await updateBillingByUserId(sql, uid, { plan: 'pro', planName: name, planStatus: 'active', billingCycle: 'monthly', currency: 'USD', creditsIncluded, currentPeriodEnd, nextAllocationDate: currentPeriodEnd })
await grantCredits({ uid, amount: creditsIncluded, reason: 'local.test', bucket: 'allocation' })
const missing = 10_000 - (await getBillingByUserId(sql, uid))!.topUpBalance
if (missing > 0) await grantCredits({ uid, amount: missing, reason: 'local.test', bucket: 'topUp' })
await sql.end({ timeout: 1 })
