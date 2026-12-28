/**
 * The price table without a database: one test per way of billing, before and after the run, and
 * the loader that turns Karan's price data into rows. Every price here is invented.
 * Run: npx tsx src/lib/media/priceTable.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { priceJob, type PriceLine } from './priceJob'
import { exampleOf, linesOf, offeredSchema, priceGaps, type LoadEntry } from './priceLoad'
import type { VendorModel } from './products'
import { priceOf, unpriced, vendorBody, withDefaults } from './rowPrice'
import { draftMade, usageAfter, UsageError, type DraftFacts, type FileFacts, type Measure } from './usage'

const S = { creditsPerUsd: 1000, markup: 2 }
type Args = Record<string, unknown>
const line = (meter: string, usd: number, o: Partial<PriceLine> = {}): PriceLine => ({ meter, usd, per: 1, when: {}, ...o })
const model = (lines: PriceLine[], measure: Measure = {}, properties: Args = {}): VendorModel => ({
  vendor: 'fal', vendorModelId: 'test/model', modelId: 'test-model', job: 'text', send: {}, example: {}, alwaysAsk: false,
  schema: { type: 'object', properties, required: [] }, measure, lines,
})
const clip = (seconds: number, o: Partial<FileFacts> = {}): FileFacts => ({ kind: 'video', field: 'video_urls', seconds, width: 1280, height: 720, fps: 24, frames: Math.round(seconds * 24), ...o })
const picture = (width = 1024, height = 1024): FileFacts => ({ kind: 'image', field: 'image_urls', width, height })

/** Credits held before the run and charged after it. */
function run(m: VendorModel, body: Args, o: { files?: FileFacts[]; made: FileFacts[]; reply?: unknown; draft?: DraftFacts }) {
  const before = priceOf(m, body, o.files ?? [], o.draft, S)
  const after = usageAfter({ before: before.usage, fixed: before.fixed, measure: m.measure, outputs: o.made, reply: o.reply })
  return { held: before.credits, upTo: before.upTo, charged: after && priceJob(m.lines, after, before.settings).credits, usage: before.usage, after }
}
const refused = (fn: () => unknown, field: string | undefined) => assert.throws(fn, (e) => e instanceof UsageError && e.field === field)

// --- By the second. ---
{
  const m = model([line('output_second', 0.07)])
  const r = run(m, { duration: 5 }, { made: [clip(5.04)] })
  assert.deepEqual([r.held, r.charged, r.upTo], [700, 700, false], 'ordered 5 s, the file is 5.04 s: 5 s are charged')
  assert.equal(run(m, { duration: '8s' }, { made: [clip(8)] }).charged, 1120, 'a length written as text')
  refused(() => priceOf(m, {}, [], undefined, S), 'duration')

  const refs = model([line('output_second', 0.1), line('input_video_second', 0.04)])
  const files = [clip(4), clip(3), clip(2), clip(1)]
  assert.equal(run(refs, { duration: 5 }, { files, made: [clip(5)] }).charged, 1800, 'the source and three reference clips at their own rate')
  assert.equal(run({ ...refs, measure: { max_input_seconds: 6 } }, { duration: 5 }, { files, made: [clip(5)] }).charged, 1480, 'the vendor bills at most 6 s of clips')
  refused(() => priceOf(refs, { duration: 5 }, [{ kind: 'video', field: 'video_urls' }], undefined, S), 'video_refs')

  const last30 = model([line('input_video_second', 0.01)], { max_clip_seconds: 30 })
  assert.equal(run(last30, {}, { files: [clip(42)], made: [clip(42)] }).charged, 600, 'only the last 30 s of a clip are used')

  // The length follows the content: held at the clip's length, charged at the file's.
  const follows = model([line('output_second', 0.05)], { seconds: 'video', round: 'up' })
  const f = run(follows, {}, { files: [clip(9.2)], made: [clip(6.1)] })
  assert.deepEqual([f.held, f.charged, f.upTo], [1000, 700, true])
  const measured = model([line('output_second', 0.05)], { seconds: 'video', fixed: true })
  assert.equal(run(measured, {}, { files: [clip(4)], made: [clip(6)] }).charged, 400, 'a vendor that bills the length it was given')
  assert.equal(run(follows, {}, { files: [clip(4)], made: [{ kind: 'video' }] }).charged, null, 'a file that cannot be measured is never guessed')
  refused(() => priceOf(model([line('output_second', 1)], { seconds: 'video', source_seconds: [3, 10] }), {}, [clip(12)], undefined, S), 'video_refs')

  const talk = model([line('output_second', 0.02)], { seconds: 'speech' })
  assert.equal(run(talk, { prompt: 'x'.repeat(80) }, { made: [clip(6)] }).held, 400, '80 letters: at most 10 s of slow speech')
  const margin = model([line('output_second', 0.01)], { seconds: 'audio', margin: { over: 20, times: 1.2 } })
  const long = run(margin, {}, { files: [{ kind: 'audio', field: 'audio_url', seconds: 100 }], made: [clip(100)] })
  assert.deepEqual([long.held, long.charged], [2400, 2400], 'the vendor bills overlapping parts: held and charged; the late bill gives back what is too much')
  assert.equal(run(margin, {}, { files: [{ kind: 'audio', field: 'audio_url', seconds: 100 }], made: [clip(20)] }).charged, 400, 'a file that needed no parts: no extra')

  // Output seconds plus the longer of the input clips and the output.
  const billed = model([line('billed_second', 0.03)])
  assert.equal(run(billed, { duration: 5 }, { files: [clip(8)], made: [clip(5)] }).charged, 780)
  assert.equal(run(billed, { duration: 5 }, { files: [clip(2)], made: [clip(5)] }).charged, 600)
}

// --- By the picture. ---
{
  const m = model([line('output_image', 0.05), line('input_image', 0.01, { included: 1 })])
  const r = run(m, { num_images: 4 }, { files: [picture(), picture(), picture()], made: [picture(), picture(), picture()] })
  assert.deepEqual([r.held, r.charged, r.upTo], [440, 340, true], 'asked for 4, got 3: 3 are charged; attached pictures have their own price')
  assert.equal(run(m, {}, { made: [picture()] }).charged, 100, 'nothing said: one picture')
  const each = model([line('output_image', 0.05)], { outputs: 'input_image' })
  assert.equal(run(each, {}, { files: [picture(), picture()], made: [picture(), picture()] }).charged, 200, 'one result per picture given')
}

// --- By the request. ---
{
  assert.equal(run(model([line('request', 0.2)]), {}, { made: [clip(9)] }).charged, 400, 'one fixed price')
  const two = model([line('request', 0.2, { when: { length: 'short' } }), line('request', 0.5, { when: { length: 'long' } })], {
    settings: { length: { from: 'input_video_second', bands: [[10, 'short'], [30, 'long']] } },
  })
  const at = (seconds: number) => run(two, {}, { files: [clip(seconds)], made: [clip(seconds)] }).charged
  assert.deepEqual([at(10), at(10.5), at(30)], [400, 1000, 1000], 'two prices by clip length')
  assert.throws(() => at(31), /no single price/, 'longer than the vendor takes: no price, refused')
}

// --- By the pixel. ---
{
  const mib = model([line('output_pixel', 0.04, { per: 1_048_576 })])
  const million = model([line('output_pixel', 0.04, { per: 1_000_000 })])
  const size = (width: number, height: number) => ({ image_size: { width, height } })
  const cost = (m: VendorModel, w: number, h: number) => run(m, size(w, h), { made: [picture(w, h)] }).charged
  assert.deepEqual([cost(mib, 1024, 1024), cost(million, 1024, 1024)], [80, 84], 'both sizes of a megapixel')
  assert.equal(cost(mib, 1920, 1080), cost(mib, 1080, 1920), 'portrait costs the same as landscape')
  assert.equal(cost(mib, 1920, 1080), 159)
  assert.equal(cost(model([line('output_pixel', 0.04, { per: 1_048_576, roundUp: true })]), 1920, 1080), 160, 'whole megapixels only')
  refused(() => priceOf(mib, { image_size: { width: 4096 } }, [picture(512, 512)], undefined, S), 'extra.image_size')
  assert.equal(run(mib, { image_size: 'square_hd' }, { made: [picture(512, 512)] }).charged, 20, 'charged by the picture that arrived')

  const above = model([line('output_image', 0.03, { when: { size: 'up to 2k' } }), line('output_image', 0.09, { when: { size: 'above 2k' } })], {
    settings: { size: { from: 'pixels', bands: [[2048 * 2048, 'up to 2K']], above: 'above 2K' } },
  })
  assert.deepEqual([cost(above, 2048, 2048), cost(above, 2560, 1440), cost(above, 2560, 2560)], [60, 60, 180], '"above 2K" is counted in pixels')

  const upscale = model([line('output_pixel', 0.5, { per: 1e9 })], { seconds: 'video', size: { times: 'upscale_factor' }, frames: { fps: 24 } })
  assert.equal(run(upscale, { upscale_factor: 2 }, { files: [clip(5)], made: [clip(5, { width: 2560, height: 1440 })] }).charged, 443, 'width × height × frames')
}

// --- By the frame. ---
{
  const m = model([line('output_frame', 0.01, { per: 16, roundUp: true })], { frames: { fps: 24 } })
  const r = run(m, { duration: 5 }, { made: [clip(5, { frames: 120 })] })
  assert.deepEqual([r.usage.amounts.output_frame, r.charged], [120, 160], '5 s × 24 frames = 8 groups of 16')
  assert.equal(run(m, { duration: 5 }, { made: [clip(5.05, { frames: 129 })] }).charged, 180, 'the frames of the finished file count')
}

// --- By the token. ---
{
  const m = model([line('video_token', 8, { per: 1e6 })], { px: { '720p': 1280 * 720, '1080p 9:16': 1088 * 1920 } })
  const r = run(m, { resolution: '720p', duration: 5 }, { made: [clip(5)] })
  assert.deepEqual([r.usage.amounts.video_token, r.held, r.charged], [108_900, 1743, 1743], 'video tokens from size and seconds')
  refused(() => priceOf(m, { resolution: '4k', duration: 5 }, [], undefined, S), 'resolution')
  assert.ok(priceOf(m, { resolution: '720p', duration: 5 }, [clip(3)], undefined, S).upTo, 'with a clip the bill can be lower')

  const text = model([line('input_token', 3, { per: 1e6 }), line('output_token', 40, { per: 1e6 })], {
    max: { input_token: 10_000, output_token: 5_000 }, reply: { input_token: 'input_tokens', output_token: 'output_tokens_details.image' },
  })
  const reply = { usage: { input_tokens: 2_000, output_tokens_details: { image: 1_500 } } }
  const t = run(text, {}, { made: [picture()], reply })
  assert.deepEqual([t.held, t.charged, t.upTo], [460, 132, true], 'held at the most, charged by the reply')
  assert.equal(run(text, {}, { made: [picture()], reply: {} }).charged, 460, 'no count in the reply: the held price stays until the bill')
  assert.throws(() => priceOf({ ...text, measure: {} }, {}, [], undefined, S), /not measured/, 'tokens nobody can count have no price')
}

// --- Prices that depend on settings, attached files and drafts. ---
{
  const m = model(
    [line('output_second', 0.1, { when: { resolution: '720p', sound: 'yes' } }), line('output_second', 0.06, { when: { resolution: '720p', sound: 'no' } }), line('output_second', 0.2, { when: { resolution: '1080p', sound: 'yes' } })],
    { settings: { sound: { field: 'generate_audio', else: 'yes' } } },
    { resolution: { type: 'string', enum: ['720p', '1080p'], default: '720p' }, generate_audio: { type: 'boolean' }, duration: { type: 'integer', minimum: 3, maximum: 10, default: 5 } }
  )
  const body = withDefaults({ duration: 5 }, m, [])
  assert.equal(body.resolution, '720p', 'a default is sent, not left to the vendor')
  const onlySlow = model([line('request', 1)], {}, { speed: { type: 'string', enum: ['slow'], default: 'slow' } })
  assert.deepEqual(withDefaults({}, onlySlow, []), { speed: 'slow' }, 'also one that is in no price line: the vendor may default to a dearer one')
  assert.equal(priceOf(m, body, [], undefined, S).credits, 1000)
  const bad = { duration: 5, resolution: '1080p', generate_audio: false }
  assert.throws(() => priceOf(m, bad, [], undefined, S), /no single price/)
  const [field] = unpriced(m, bad, [], undefined, S).fields
  assert.deepEqual([field!.field, field!.allowed], ['resolution', ['720p']], 'refused with the values that have a price')

  const attached = model([line('output_second', 0.1, { when: { clip: 'no' } }), line('output_second', 0.3, { when: { clip: 'yes' } })], { settings: { clip: { has: 'video' } } })
  assert.equal(run(attached, { duration: 5 }, { made: [clip(5)] }).charged, 1000)
  assert.equal(run(attached, { duration: 5 }, { files: [clip(2)], made: [clip(5)] }).charged, 3000)

  const edit = { ...m, measure: { ...m.measure, fill_duration: true as const } }
  assert.equal(withDefaults({}, edit, [clip(7.4)]).duration, 7, 'an edit is as long as its clip')
  assert.equal(withDefaults({}, edit, [clip(2)]).duration, 3, 'but never shorter than the vendor makes')

  const maker: Measure = { draft: { when: { draft: true }, id: 'draft_id', days: 7 } }
  assert.equal(draftMade(maker, { duration: 5 }, []), undefined, 'a normal job is no draft')
  const made = draftMade(maker, { duration: 6, draft: true, aspect_ratio: '9:16' }, [clip(2)])
  assert.deepEqual(made, { id: 'draft_id', days: 7, seconds: 6, aspect: '9:16', video: true })
  const finish = model([line('output_second', 0.1, { when: { from_clip: 'no' } }), line('output_second', 0.15, { when: { from_clip: 'yes' } })], { seconds: 'draft', settings: { from_clip: { draft: 'video' } } })
  assert.equal(run(finish, {}, { draft: made, made: [clip(6.05)] }).charged, 1800, 'finishing a draft costs its own length')
}

// --- The vendor's own names. ---
assert.deepEqual(
  vendorBody({ mode: 'fast', sound: 'yes', look: 'warm', image_urls: ['a', 'b'] }, { mode: null, sound: { to: 'generate_audio', map: { yes: 'on' } }, image_urls: { to: 'elements', item: { url: '$', name: 'image $n' } } }),
  { generate_audio: 'on', look: 'warm', elements: [{ url: 'a', name: 'image 1' }, { url: 'b', name: 'image 2' }] }
)

// --- The loader. ---
{
  const vendor = {
    description: 'the vendor’s own words',
    properties: {
      prompt: { type: 'string', description: 'text' }, resolution: { type: 'string', enum: ['480p', '720p', '1080p'], default: '1080p' },
      duration: { anyOf: [{ enum: ['auto', '4', '6', '8'] }], default: 'auto' }, enable_safety_checker: { type: 'boolean' }, seed: { type: 'integer' }, trick: { type: 'string' },
    },
    required: ['prompt', 'trick'],
  }
  const price = (resolution: string, usd: number) => ({ meter: 'output_second', when: { resolution }, usd, per: 1 })
  const entry: LoadEntry = {
    product: 'test-model', vendor: 'fal', path: 'test/model', job: 'text', hide: ['trick'], deny: { resolution: ['480p'] }, optional: ['trick'],
    prices: [price('720p', 0.1), price('1080p', 0.2)],
  }
  const schema = offeredSchema(vendor, entry, 'video')
  const props = schema.properties as Record<string, { default?: unknown; enum?: unknown[] }>
  assert.deepEqual(Object.keys(props), ['prompt', 'resolution', 'duration', 'seed'], 'only what we offer')
  assert.deepEqual([props.resolution!.default, props.resolution!.enum], ['720p', ['720p', '1080p']])
  assert.equal(props.duration!.default, '4', 'the length nearest to 5 s, never "auto"')
  assert.ok(!/auto|own words/.test(JSON.stringify(schema)))
  assert.deepEqual(priceGaps(entry, vendor, schema), [])

  const gaps = (e: Partial<LoadEntry>) => {
    const all = { ...entry, ...e }
    return priceGaps(all, vendor, offeredSchema(vendor, all, 'video')).join('; ')
  }
  assert.match(gaps({ prices: [price('720p', 0.1)] }), /"1080p"\}: no single price/, 'a setting without a price')
  assert.match(gaps({ prices: [...entry.prices, price('720p', 0.3)] }), /no single price/, 'two prices for one setting')
  assert.match(gaps({ prices: [...entry.prices, price('4k', 0.3)] }), /no setting reaches the line output_second \{"resolution":"4k"\}/)
  assert.match(gaps({ optional: [] }), /the vendor needs trick/)
  assert.equal(gaps({ prices: [price('720p', 0.1)], hidden: [{ resolution: '1080p' }] }), '', 'hidden on purpose')

  const loaded = { ...model(linesOf(entry)), schema }
  const ex = exampleOf(loaded, 'video', S)
  assert.deepEqual([ex.credits, ex.settings.resolution, ex.settings.duration], [800, '720p', 4], 'the everyday example')
}

console.log('priceTable.selfcheck: ok')
