/**
 * Tier enumeration from a Fal queue OpenAPI doc (Decision 19).
 * Run: npx tsx src/lib/media/priceSync.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { tierKeyFor } from './mediaPrice'
import { fillRequired, SAMPLE_MEDIA } from './higgsfieldMap'
import * as priceSync from './priceSync'
import { tierDimensions, tierInputs } from './priceSync'

const endpoint = 'fal-ai/demo/text-to-video'
const doc = {
  paths: {
    [`/${endpoint}`]: {
      post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/In' } } } } },
    },
  },
  components: {
    schemas: {
      In: {
        allOf: [{ $ref: '#/components/schemas/Base' }],
        properties: {
          resolution: { allOf: [{ $ref: '#/components/schemas/Res' }] },
          generate_audio: { type: 'boolean' },
          duration: { enum: ['5', '10'] },
        },
      },
      Base: { properties: { prompt: { type: 'string' }, quality: { enum: ['standard', 'high'] } } },
      Res: { enum: ['480p', '1080p'] },
    },
  },
}

const dims = tierDimensions(doc, endpoint)
assert.deepEqual(dims, [
  ['resolution', ['480p', '1080p']],
  ['quality', ['standard', 'high']],
  ['generate_audio', [false, true]],
])
const tiers = tierInputs(dims)
assert.equal(tiers.length, 8)
assert.equal(new Set(tiers.map(tierKeyFor)).size, 8, 'every combination has its own tier key')
assert.ok(tiers.map(tierKeyFor).includes('generate_audio=true,quality=high,resolution=1080p'))

// The estimate gets every required input: sample files for URL fields, the default or first enum value.
assert.deepEqual(
  fillRequired(
    { prompt: 'p' },
    {
      required: ['prompt', 'image_url', 'reference_video_urls', 'style', 'mode'],
      properties: { style: { allOf: [{ enum: ['anime', 'real'] }] } as never, mode: { enum: ['a', 'b'], default: 'b' }, reference_video_urls: { type: 'array' } },
    }
  ),
  { prompt: 'p', image_url: SAMPLE_MEDIA.image, reference_video_urls: [SAMPLE_MEDIA.video], style: 'anime', mode: 'b' }
)
assert.equal(fillRequired({}, { required: ['draft_id'] }), null, 'an input with no sample cannot be estimated')
assert.ok(!('defaultTierCosts' in priceSync), 'no default/highest-tier price is synthesized')

assert.deepEqual(tierInputs([]), [{}])
assert.equal(tierKeyFor({ ...tierInputs([])[0] }), 'default')
assert.deepEqual(tierDimensions({}, endpoint), [], 'missing schema → default tier only')

console.log('priceSync.selfcheck: ok')
