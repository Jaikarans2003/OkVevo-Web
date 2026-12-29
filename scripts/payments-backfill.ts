/**
 * Reads every past Razorpay payment once into `payments`, the list on /admin. Changes no credits
 * and nothing at Razorpay. Safe to run again.
 *
 *   npx tsx scripts/payments-backfill.ts                       # count them, write nothing
 *   npx tsx scripts/payments-backfill.ts --apply               # write, local database only
 *   npx tsx scripts/payments-backfill.ts --apply --not-local   # write to DATABASE_URL (needs Karan's yes)
 *
 * Needs RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET of the same place as the database.
 */
import { readPastPayments, recordPayment, type PaymentLists } from '../src/lib/billing/payments'
import { razorpayClient } from '../src/lib/billing/razorpayClient'
import { sql } from '../src/lib/db/client'
import { isLocalDatabaseUrl } from '../src/lib/db/localOnly'

async function main() {
  const apply = process.argv.includes('--apply')
  if (apply && !isLocalDatabaseUrl(process.env.DATABASE_URL) && !process.argv.includes('--not-local')) {
    throw new Error('DATABASE_URL is not a local database. Staging and production need Karan’s yes and --not-local.')
  }
  const { RAZORPAY_KEY_ID: key_id, RAZORPAY_KEY_SECRET: key_secret } = process.env
  if (!key_id || !key_secret) throw new Error('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are not set')
  const all = await readPastPayments(razorpayClient({ key_id, key_secret }) as unknown as PaymentLists, apply ? recordPayment : undefined)
  const sums = new Map<string, { n: number; minor: number }>()
  for (const { payment, status } of all) {
    const key = `${status} ${payment.currency}`
    const s = sums.get(key) ?? { n: 0, minor: 0 }
    sums.set(key, { n: s.n + 1, minor: s.minor + payment.amount - (Number(payment.amount_refunded) || 0) })
  }
  for (const [key, s] of [...sums].sort()) console.log(`${key}: ${s.n} payments, ${(s.minor / 100).toFixed(2)} after refunds`)
  console.log(apply ? `${all.length} payments written` : `${all.length} payments read, nothing written (add --apply)`)
  await sql.end({ timeout: 5 })
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
