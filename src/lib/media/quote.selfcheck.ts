/**
 * Media quote route stays read-only (no reserve/debit).
 * Run: npx tsx src/lib/media/quote.selfcheck.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const quoteSrc = readFileSync(
  path.join(import.meta.dirname, '..', '..', 'app', 'api', 'gateway', 'media', 'quote', 'route.ts'),
  'utf8'
)
for (const forbidden of [
  'reserveCredits',
  'reconcileCredits',
  'releaseCredits',
  'reserveFalRun',
  'patchGatewayJob',
]) {
  assert.ok(!quoteSrc.includes(forbidden), `media quote must stay read-only — found ${forbidden}`)
}
assert.ok(quoteSrc.includes('quoteProduct'), 'media quote must price from the price table')

console.log('quote.selfcheck: ok')
