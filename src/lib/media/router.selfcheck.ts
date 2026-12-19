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

const falManual: MediaRouteCandidate = {
  vendor: 'fal',
  vendorModelId: 'fal-ai/x',
  priceCredits: 100,
  certainty: 'manual',
}
const hfLive: MediaRouteCandidate = {
  vendor: 'higgsfield',
  vendorModelId: 'soul/v1',
  priceCredits: 120,
  certainty: 'live',
}

const ordered = orderRoutes([falManual, hfLive], { runId: 'run-a', modelId: 'soul' })
assert.equal(ordered[0]?.vendor, 'higgsfield', 'live estimate wins over a cheaper manual cost')

const estimate: MediaRouteCandidate = { ...falManual, priceCredits: 50, certainty: 'manual_estimate' }
assert.equal(
  orderRoutes([estimate, falManual], { runId: 'run-a', modelId: 'x' })[0]?.certainty,
  'manual',
  'manual beats manual_estimate'
)

const falLive: MediaRouteCandidate = { vendor: 'fal', vendorModelId: 'fal-ai/y', priceCredits: 50, certainty: 'live' }
const cheapest = orderRoutes([falLive, hfLive], { runId: 'run-b', modelId: 'soul' })
assert.equal(cheapest[0]?.vendor, 'fal', 'same certainty → cheaper first')

// Breaker opens after 3 failures in window.
resetCircuitBreakers()
recordRouteFailure('fal', 'm1', 1_000)
recordRouteFailure('fal', 'm1', 2_000)
assert.equal(circuitIsOpen('fal', 'm1', 3_000), false)
recordRouteFailure('fal', 'm1', 3_000)
assert.equal(circuitIsOpen('fal', 'm1', 3_100), true)

const filtered = orderRoutes([falManual], { runId: 'run-c', modelId: 'm1', nowMs: 3_100 })
assert.equal(filtered.length, 0, 'open breaker excludes route')

console.log('router.selfcheck: ok')
