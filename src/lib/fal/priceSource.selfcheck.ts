/**
 * Price source order, maker match, cap, manual drift.
 * Run: npx tsx src/lib/fal/priceSource.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { matchMaker, proposeAdditions, selectCatalog } from './catalogPolicy.ts'
import {
  manualPriceNeedsReview,
  priceMismatch,
  resolveRoutePrice,
} from './priceSource.ts'
import { driftExceedsThreshold } from '../media/reconcileDrift.ts'
import { orderRoutes } from '../media/router.ts'

const base = {
  unit: 'units',
  unitPrice: 0.15,
  quantity: 1,
  historicalUsd: 0.04,
  estimateUsd: null as number | null,
  manual: null,
}

assert.equal(resolveRoutePrice({ ...base, estimateUsd: 0.2 })?.source, 'estimate')
assert.equal(resolveRoutePrice(base)?.source, 'historical')
assert.equal(
  resolveRoutePrice({ ...base, unit: 'images', quantity: 2, historicalUsd: null })?.usd,
  0.3
)
assert.equal(
  resolveRoutePrice({
    ...base,
    historicalUsd: null,
    manual: { unit: 'images', unitPrice: 0.05 },
    quantity: 2,
  })?.source,
  'manual'
)
assert.equal(resolveRoutePrice({ ...base, historicalUsd: null, manual: null }), null)

const manualOnlyAfter = resolveRoutePrice({
  estimateUsd: 1,
  unit: 'images',
  unitPrice: 0.1,
  quantity: 1,
  historicalUsd: 0.2,
  manual: { unit: 'images', unitPrice: 9 },
})
assert.equal(manualOnlyAfter?.source, 'estimate')

assert.equal(priceMismatch(1, 0.2), true)
assert.equal(priceMismatch(0.2, 1), true)
assert.equal(priceMismatch(1, 0.5), false)

assert.equal(matchMaker({ endpointId: 'openai/gpt-image-2' }), 'OpenAI')
assert.equal(matchMaker({ endpointId: 'fal-ai/nano-banana-pro' }), 'Google')
assert.equal(matchMaker({ endpointId: 'fal-ai/veo3.1' }), 'Google')
assert.equal(matchMaker({ endpointId: 'bytedance/seedance-2.0/text-to-video' }), 'ByteDance')
assert.equal(matchMaker({ endpointId: 'fal-ai/flux-2-pro' }), 'Black Forest Labs')
assert.equal(matchMaker({ endpointId: 'fal-ai/flux/schnell' }), null)
assert.equal(matchMaker({ endpointId: 'minimax/h3/text-to-video' }), 'MiniMax')
assert.equal(matchMaker({ endpointId: 'fal-ai/kling-video/v3/4k/text-to-video' }), 'Kling')
assert.equal(matchMaker({ endpointId: 'alibaba/wan-3.0-prime/text-to-video' }), 'Alibaba')
assert.equal(matchMaker({ endpointId: 'fal-ai/qwen-image' }), 'Alibaba')
assert.equal(matchMaker({ endpointId: 'xai/grok-imagine-video/v1.5/text-to-video' }), 'xAI')
assert.equal(matchMaker({ endpointId: 'fal-ai/pixverse/v6/text-to-video' }), 'PixVerse')
assert.equal(matchMaker({ endpointId: 'bria/fibo-edit-1.5/edit' }), 'Bria')
assert.equal(matchMaker({ endpointId: 'mureka/api/generate/lyrics-video' }), 'Mureka')
assert.equal(matchMaker({ endpointId: 'fal-ai/ideogram/v3' }), null)

const picked = selectCatalog(
  [
    {
      endpointId: 'a-old',
      displayName: 'Old',
      maker: 'Google',
      releasedAt: '2020-01-01',
      groupKey: 'fam',
      deprecated: true,
      highlighted: false,
      category: 'text-to-image',
    },
    {
      endpointId: 'a-new',
      displayName: 'New',
      maker: 'Google',
      releasedAt: '2026-01-01',
      groupKey: 'fam',
      deprecated: false,
      highlighted: false,
      category: 'text-to-image',
    },
    {
      endpointId: 'b',
      displayName: 'B',
      maker: 'OpenAI',
      releasedAt: '2024-01-01',
      groupKey: 'other',
      deprecated: false,
      highlighted: false,
      category: 'text-to-video',
    },
  ],
  1
)
assert.deepEqual(picked.kept.map((k) => k.endpointId), ['a-new'])
assert.ok(picked.dropped.some((d) => d.endpointId === 'a-old' && d.reason === 'superseded'))
assert.ok(picked.dropped.some((d) => d.endpointId === 'b' && d.reason === 'cap'))

const proposed = proposeAdditions(
  [
    {
      endpointId: 'fal-ai/ideogram/v3',
      displayName: 'Ideogram',
      maker: null,
      releasedAt: '2025-01-01',
      groupKey: null,
      deprecated: false,
      highlighted: true,
      category: 'text-to-image',
    },
  ],
  10
)
assert.equal(proposed.length, 1)
assert.ok(proposed[0]!.why.length > 10)

assert.equal(
  manualPriceNeedsReview('2020-01-01T00:00:00Z', new Date('2026-12-17T00:00:00Z')),
  true
)
assert.equal(driftExceedsThreshold(1.2, 1), true)
assert.equal(driftExceedsThreshold(1.01, 1), false)

const ranked = orderRoutes(
  [
    {
      vendor: 'fal',
      vendorModelId: 'fal-ai/x',
      rawUsd: 0.01,
      exactQuote: false,
      certainty: 'historical',
    },
    {
      vendor: 'higgsfield',
      vendorModelId: 'soul',
      rawUsd: 0.2,
      exactQuote: true,
      certainty: 'exact',
    },
  ],
  { runId: 'r', modelId: 'm' }
)
assert.equal(ranked[0]?.certainty, 'exact')

console.log('priceSource.selfcheck: ok')
