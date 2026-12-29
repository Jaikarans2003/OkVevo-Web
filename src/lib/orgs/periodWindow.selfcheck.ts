/**
 * Layer 1: usage period window.
 * Run: npx tsx src/lib/orgs/periodWindow.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { usagePeriodWindow } from './periodWindow.ts'

const now = new Date('2026-03-15T12:00:00.000Z')

const prepaid = usagePeriodWindow({
  accessMode: 'prepaid',
  billingCycle: null,
  currentPeriodEnd: null,
  now,
})
assert.equal(prepaid.from.toISOString(), '2026-03-01T00:00:00.000Z')
assert.equal(prepaid.to.toISOString(), '2026-04-01T00:00:00.000Z')

const periodEnd = new Date('2026-03-20T00:00:00.000Z')
const monthly = usagePeriodWindow({
  accessMode: 'subscription',
  billingCycle: 'monthly',
  currentPeriodEnd: periodEnd,
  now,
})
assert.equal(monthly.from.toISOString(), '2026-02-20T00:00:00.000Z')
assert.equal(monthly.to.toISOString(), now.toISOString())

// Wallets store "yearly". Plan credits come every month, so the period is the credit month now.
const yearly = (nowIso: string, endIso = '2026-12-31T18:30:00.000Z') => {
  const w = usagePeriodWindow({
    accessMode: 'subscription',
    billingCycle: 'yearly',
    currentPeriodEnd: new Date(endIso),
    now: new Date(nowIso),
  })
  return [w.from.toISOString(), w.to.toISOString()]
}
assert.deepEqual(yearly('2026-06-10T00:00:00.000Z'), ['2026-05-31T18:30:00.000Z', '2026-06-10T00:00:00.000Z'])
assert.deepEqual(yearly('2026-12-31T00:00:00.000Z'), ['2026-11-30T18:30:00.000Z', '2026-12-31T00:00:00.000Z'])
assert.deepEqual(yearly('2026-01-02T00:00:00.000Z'), ['2025-12-31T18:30:00.000Z', '2026-01-02T00:00:00.000Z'])
assert.deepEqual(yearly('2027-02-01T00:00:00.000Z'), ['2026-11-30T18:30:00.000Z', '2026-12-31T18:30:00.000Z'], 'ended')

console.log('periodWindow.selfcheck: ok')
