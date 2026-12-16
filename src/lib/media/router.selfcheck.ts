/**
 * Router preference + breaker (B5).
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

const falEst: MediaRouteCandidate = {
  vendor: 'fal',
  vendorModelId: 'fal-ai/x',
  rawUsd: 0.1,
  exactQuote: false,
  certainty: 'historical',
}
const hfExact: MediaRouteCandidate = {
  vendor: 'higgsfield',
  vendorModelId: 'soul/v1',
  rawUsd: 0.12,
  exactQuote: true,
  certainty: 'exact',
}

// Exact beats a cheaper historical quote.
const ordered = orderRoutes([falEst, hfExact], {
  runId: 'run-a',
  modelId: 'soul',
  taggedBilling: true,
})
assert.equal(ordered[0]?.vendor, 'higgsfield', 'exact certainty wins over cheaper historical')

const falExact: MediaRouteCandidate = {
  vendor: 'fal',
  vendorModelId: 'fal-ai/y',
  rawUsd: 0.05,
  exactQuote: true,
  certainty: 'exact',
}
const cheapest = orderRoutes([falExact, hfExact], {
  runId: 'run-b',
  modelId: 'soul',
})
assert.equal(cheapest[0]?.vendor, 'fal', 'same certainty → cheaper first')

// Breaker opens after 3 failures in window.
resetCircuitBreakers()
recordRouteFailure('fal', 'm1', 1_000)
recordRouteFailure('fal', 'm1', 2_000)
assert.equal(circuitIsOpen('fal', 'm1', 3_000), false)
recordRouteFailure('fal', 'm1', 3_000)
assert.equal(circuitIsOpen('fal', 'm1', 3_100), true)

const filtered = orderRoutes([falEst], {
  runId: 'run-c',
  modelId: 'm1',
  taggedBilling: true,
  nowMs: 3_100,
})
assert.equal(filtered.length, 0, 'open breaker excludes route')

console.log('router.selfcheck: ok')
