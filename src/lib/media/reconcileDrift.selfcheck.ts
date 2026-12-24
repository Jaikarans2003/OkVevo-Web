/**
 * Reconcile drift fixture (with + without drift).
 * Run: npx tsx src/lib/media/reconcileDrift.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { driftExceedsThreshold, driftPct, manualCostReport, needsPriceAlert } from './reconcileDrift.ts'

assert.equal(driftPct(1.0, 1.0), 0)
assert.ok((driftPct(1.06, 1.0) ?? 0) > 0.05)
assert.equal(driftExceedsThreshold(1.06, 1.0), true)
assert.equal(driftExceedsThreshold(1.04, 1.0), false)
assert.equal(driftPct(0, 0), null)
assert.equal(driftExceedsThreshold(10, 0), false)

// Stale-manual fixture: >30 days flagged; every manual_estimate listed.
const now = Date.parse('2026-12-18T00:00:00Z')
const report = manualCostReport(
  [
    { vendor: 'fal', model_path: 'a', tier_key: 'default', cost_usd: 0.1, source: 'manual', valid_from: new Date(now - 31 * 864e5) },
    { vendor: 'fal', model_path: 'b', tier_key: 'default', cost_usd: 0.2, source: 'manual', valid_from: new Date(now - 29 * 864e5) },
    { vendor: 'higgsfield', model_path: 'c', tier_key: 'resolution=720p', cost_usd: 0.3, source: 'manual_estimate', valid_from: new Date(now - 1 * 864e5) },
  ],
  now
)
assert.deepEqual(report.stale, ['fal a [default] $0.1'])
assert.deepEqual(report.estimates, ['higgsfield c [resolution=720p] $0.3'])

// Models hidden as needs_price: the daily alert names the ones added in the last day, and the total.
assert.equal(
  needsPriceAlert(
    [
      { id: 'new-video', created_at: new Date(now - 3600_000) },
      { id: 'old-image', created_at: new Date(now - 3 * 864e5) },
    ],
    now
  ),
  '1 new model waits for an approved price (hidden as needs_price): new-video. 2 in all.'
)
assert.equal(needsPriceAlert([{ id: 'old-image', created_at: new Date(now - 3 * 864e5) }], now), null, 'nothing new → no alert')

console.log('reconcileDrift.selfcheck: ok')
