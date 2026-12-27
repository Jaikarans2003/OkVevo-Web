/**
 * Reconcile drift fixture (with + without drift).
 * Run: npx tsx src/lib/media/reconcileDrift.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { driftExceedsThreshold, driftPct } from './reconcileDrift.ts'

assert.equal(driftPct(1.0, 1.0), 0)
assert.ok((driftPct(1.06, 1.0) ?? 0) > 0.05)
assert.equal(driftExceedsThreshold(1.06, 1.0), true)
assert.equal(driftExceedsThreshold(1.04, 1.0), false)
assert.equal(driftPct(0, 0), null)
assert.equal(driftExceedsThreshold(10, 0), false)

console.log('reconcileDrift.selfcheck: ok')
