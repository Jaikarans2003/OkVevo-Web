/**
 * Assert ledgerTypeLabel maps credit_transactions types/reasons for display.
 * Run: npx tsx src/components/portal/dashboard/personal/format.ledgercheck.ts
 */
import assert from 'node:assert/strict'

import { ledgerTypeLabel } from './format'

assert.equal(ledgerTypeLabel({ type: 'debit' }), 'Usage')
assert.equal(ledgerTypeLabel({ type: 'grant', reason: 'top_up' }), 'Credit top-up')
assert.equal(ledgerTypeLabel({ type: 'grant', reason: 'nia_add_credits' }), 'Credit top-up')
assert.equal(ledgerTypeLabel({ type: 'grant', reason: 'subscription.activated' }), 'Plan credits')
assert.equal(ledgerTypeLabel({ type: 'expire' }), 'Expired')

console.log('format.ledgercheck: ok')