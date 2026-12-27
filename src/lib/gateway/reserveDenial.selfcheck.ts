/**
 * Section E credit messages: the right sentence and amounts for the paying wallet.
 * Run: npx tsx src/lib/gateway/reserveDenial.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { creditShortfall } from './reserveDenial'

const refundLine = (n: string, ref: string) =>
  `Your refund of ${n} credits is being processed. Please check back in a few minutes. If it hasn't arrived within an hour, email help@okvevo.com with reference ${ref}.`

// Held by running jobs, and that money would cover it.
assert.deepEqual(creditShortfall({ needed: 1000, available: 400, held: 800, refund: 0 }), {
  kind: 'credits_held',
  needed: 1000,
  available: 400,
  held: 800,
  refund: 0,
  message: '800 credits are held for chats and generations that are still running or were just stopped. Please try again shortly.',
})

// A refund on its way covers it.
const refund = creditShortfall({ needed: 1000, available: 0, held: 0, refund: 1200, reference: 'job-1' })
assert.equal(refund.kind, 'refund_pending')
assert.equal(refund.message, refundLine('1,200', 'job-1'))

// Refund and hold both apply: refund first, both amounts.
const both = creditShortfall({ needed: 2000, available: 100, held: 900, refund: 1200, reference: 'job-2' })
assert.equal(both.kind, 'refund_pending')
assert.equal(both.message, `${refundLine('1,200', 'job-2')} 900 credits are held for chats and generations that are still running or were just stopped. Please try again shortly.`)

// Held money would not cover it: say what's really available.
const short = creditShortfall({ needed: 5000, available: 300, held: 800, refund: 0 })
assert.equal(short.kind, 'insufficient')
assert.equal(short.message, 'This needs 5,000 credits and you have 300 available. Choose a cheaper option, top up or upgrade.')

// Nothing left.
const out = creditShortfall({ needed: 6, available: 0, held: 0, refund: 0 })
assert.equal(out.kind, 'out')
assert.equal(out.message, "You're out of credits. Top up or upgrade to continue.")
assert.equal(creditShortfall({ needed: 6, available: -50, held: 0, refund: 0 }).kind, 'out', 'a negative credit line is nothing left')

console.log('reserveDenial.selfcheck: ok')
