/**
 * Router preference + breaker (B5, r6 Decision 3).
 * Run: npx tsx src/lib/media/router.selfcheck.ts
 */
import assert from 'node:assert/strict'

import {
  orderRoutes,
  recordRouteFailure,
  resetCircuitBreakers,
  circuitIsOpen,
  type MediaRouteCandidate,
} from './router.ts'

resetCircuitBreakers()

const fal: MediaRouteCandidate = {
  vendor: 'fal',
  vendorModelId: 'fal-ai/x',
  priceCredits: 100,
}
const hf: MediaRouteCandidate = {
  vendor: 'higgsfield',
  vendorModelId: 'soul/v1',
  priceCredits: 120,
}

const cheapest = orderRoutes([hf, fal], { runId: 'run-b', modelId: 'soul' })
assert.equal(cheapest[0]?.vendor, 'fal', 'cheaper first')

// Breaker opens after 3 failures in window.
resetCircuitBreakers()
recordRouteFailure('fal', 'm1', 1_000)
recordRouteFailure('fal', 'm1', 2_000)
assert.equal(circuitIsOpen('fal', 'm1', 3_000), false)
recordRouteFailure('fal', 'm1', 3_000)
assert.equal(circuitIsOpen('fal', 'm1', 3_100), true)

const filtered = orderRoutes([fal], { runId: 'run-c', modelId: 'm1', nowMs: 3_100 })
assert.equal(filtered.length, 0, 'open breaker excludes route')

console.log('router.selfcheck: ok')
