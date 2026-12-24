/**
 * Fal quantity + 0.2c meter tests. Especially duration=7 vs inference_time=276.
 * Run: npx tsx src/lib/fal/quantity.selfcheck.ts
 */
import assert from 'node:assert/strict';

import { FAL_PAGES, adjustedUsd, pageRatio, quantity } from './quantity.ts';
import { parseFalQueuePath } from './queuePath.ts';

const UNIT_PRICE = 3.25 / 7;

const trap = quantity({
  unit: 'seconds',
  args: { duration: 7 },
  metrics: { inference_time: 276 },
  timings: { inference: 276 },
  payload: { video: { duration: 7 } },
});
assert.equal(trap, 7);
const trapUsd = UNIT_PRICE * trap;
assert.ok(Math.abs(trapUsd - 3.25) < 1e-9, `expected ~$3.25, got ${trapUsd}`);
assert.ok(trapUsd < 10, 'must not bill wall-clock');
assert.notEqual(276 * UNIT_PRICE, trapUsd);

const images = quantity({
  unit: 'images',
  args: { num_images: 2 },
  metrics: { inference_time: 99 },
});
assert.equal(images, 2);

assert.equal(quantity({ unit: 'request', args: {} }), 1);
assert.equal(quantity({ unit: 'generations', args: {} }), 1);
assert.equal(quantity({ unit: 'minutes', args: { duration: 30 } }), 0.5);
let unitsThrew = false;
try {
  quantity({ unit: 'units', args: { num_images: 3 } });
} catch {
  unitsThrew = true;
}
assert.equal(unitsThrew, true, 'units is not one image');
assert.equal(quantity({ unit: 'videos', args: {} }), 1);
assert.equal(quantity({ unit: 'input seconds', args: { duration: 4 } }), 4);
let oneThrew = false;
try {
  quantity({ unit: '1', args: {} });
} catch {
  oneThrew = true;
}
assert.equal(oneThrew, true, 'literal unit 1 is not one image');
assert.equal(
  quantity({ unit: '30 frames', args: { num_frames: 60 } }),
  2
);

const mp = quantity({
  unit: 'megapixels',
  endpoint: 'fal-ai/flux-2/klein/9b',
  args: { image_size: { width: 1024, height: 1024 } },
});
assert.equal(mp, (1024 * 1024) / 1e6);
assert.ok(Math.abs(mp * 0.006 - 0.006291456) < 1e-12);

const ltxQty = quantity({
  unit: 'megapixels',
  endpoint: 'fal-ai/ltx-2.3-22b/text-to-video',
  args: { width: 1280, height: 720, num_frames: 121 },
});
// 1280×720×121 = 111.5136 MP → ceil 112; page example ≈$0.179
assert.equal(ltxQty, Math.ceil((1280 * 720 * 121) / 1e6));
assert.equal(ltxQty, 112);
assert.ok(Math.abs(ltxQty * 0.001605 - 0.17976) < 1e-9);

const seedance = quantity({
  unit: '1000 tokens',
  endpoint: 'bytedance/seedance-2.0/text-to-video',
  args: { width: 1280, height: 720, duration: 7 },
  metrics: { inference_time: 276 },
});
// 7s → 169 frames; floor(1280×720×169/1024)/1000
assert.equal(seedance, Math.floor((720 * 1280 * 169) / 1024) / 1000);
const wallClockTokens = Math.floor((720 * 1280 * (Math.round(276 * 24) + 1)) / 1024) / 1000;
assert.notEqual(seedance, wallClockTokens);

let threw = false;
try {
  quantity({ unit: 'compute seconds', args: {}, metrics: { inference_time: 276 } });
} catch {
  threw = true;
}
assert.equal(threw, true, 'compute seconds is not consulted for 6a');

let gptUnitsThrew = false;
try {
  quantity({ unit: 'units', endpoint: 'fal-ai/gpt-image-1.5', args: { num_images: 2 } });
} catch {
  gptUnitsThrew = true;
}
assert.equal(gptUnitsThrew, true);

const veo = adjustedUsd({
  endpoint: 'fal-ai/veo3.1',
  args: { generate_audio: false, resolution: '720p' },
  unitPrice: 0.4,
  qty: 8,
});
assert.equal(veo, 0.4 * 8 * 0.5);
// Each Veo 3.1 tier has its own page rates: Fast 0.10/0.15, 4K 0.30/0.35; Lite 720p 0.03/0.05, 1080p 0.05/0.08.
const veoFast = (args: Record<string, unknown>) => adjustedUsd({ endpoint: 'fal-ai/veo3.1/fast', args, unitPrice: 0.15, qty: 8 });
assert.ok(Math.abs(veoFast({ generate_audio: false, resolution: '1080p' }) - 0.1 * 8) < 1e-9);
assert.ok(Math.abs(veoFast({ generate_audio: true, resolution: '4k' }) - 0.35 * 8) < 1e-9);
const veoLite = adjustedUsd({ endpoint: 'fal-ai/veo3.1/lite', args: { generate_audio: true, resolution: '1080p' }, unitPrice: 0.05, qty: 8 });
assert.ok(Math.abs(veoLite - 0.08 * 8) < 1e-9);
// A missing resolution or sound setting is never guessed: no page rate, so no unit price.
const veoPage = FAL_PAGES['fal-ai/veo3.1/lite']!;
assert.equal(pageRatio(veoPage, { generate_audio: false }), null);
assert.equal(pageRatio(veoPage, { resolution: '1080p' }), null);
assert.equal(pageRatio(FAL_PAGES['fal-ai/veo3.1']!, { generate_audio: true }), null);
// The fal job meter bills what fal runs: its defaults (sound on, 720p) fill a missing setting.
assert.ok(Math.abs(adjustedUsd({ endpoint: 'fal-ai/veo3.1', args: { resolution: '4k' }, unitPrice: 0.4, qty: 8 }) - 0.6 * 8) < 1e-9);
assert.ok(Math.abs(adjustedUsd({ endpoint: 'fal-ai/veo3.1', args: { generate_audio: false }, unitPrice: 0.4, qty: 8 }) - 0.2 * 8) < 1e-9);
assert.ok(Math.abs(adjustedUsd({ endpoint: 'fal-ai/veo3.1', args: { generate_audio: false, resolution: null }, unitPrice: 0.4, qty: 8 }) - 0.2 * 8) < 1e-9);

const submit = parseFalQueuePath(['fal-ai', 'flux-2', 'klein', '9b']);
assert.deepEqual(submit, { kind: 'submit', endpoint: 'fal-ai/flux-2/klein/9b' });
const status = parseFalQueuePath([
  'fal-ai',
  'flux-2',
  'klein',
  '9b',
  'requests',
  'req-1',
  'status',
]);
assert.equal(status.kind, 'status');
assert.equal(status.requestId, 'req-1');
assert.equal(status.endpoint, 'fal-ai/flux-2/klein/9b');

console.log('quantity.selfcheck: ok');
