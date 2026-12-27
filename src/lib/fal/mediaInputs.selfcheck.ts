/**
 * The files of a vendor's answer, as they are kept on record.
 * Run: npx tsx src/lib/fal/mediaInputs.selfcheck.ts
 */
import assert from 'node:assert/strict';

import {
  falMediaIndexFields,
  payloadMediaEntries,
} from '@/lib/fal/mediaInputs';

// Payload → falMediaIndex entries.
const v = payloadMediaEntries(
  'alibaba/wan-3.0-prime/text-to-video',
  { video: { url: 'https://v3b.fal.media/files/a.mp4' }, duration: 6, seed: 1 },
  { duration: 5 }
);
assert.deepEqual(v, [
  { url: 'https://v3b.fal.media/files/a.mp4', kind: 'video', seconds: 6, width: undefined, height: undefined },
]);
assert.deepEqual(falMediaIndexFields(v[0]), {
  url: 'https://v3b.fal.media/files/a.mp4',
  kind: 'video',
  seconds: 6,
});
assert.deepEqual(
  falMediaIndexFields({
    url: 'https://v3b.fal.media/files/c.png',
    kind: 'image',
    width: undefined,
    height: undefined,
  }),
  { url: 'https://v3b.fal.media/files/c.png', kind: 'image' }
);
const sd = payloadMediaEntries(
  'bytedance/seedance-2.5/reference-to-video',
  { video: { url: 'https://v3b.fal.media/files/b.mp4' } },
  { duration: 8 }
);
assert.equal(sd[0].seconds, 8); // requested duration fallback (seedance bills requested)
const gpt = payloadMediaEntries('openai/gpt-image-2/edit', { images: [{ url: 'https://v3b.fal.media/files/c.png', width: 1024, height: 1024 }] }, {});
assert.equal(gpt[0].kind, 'image');
assert.equal(gpt[0].width, 1024);
const mus = payloadMediaEntries('minimax/music-3', { audio: { url: 'https://v3b.fal.media/files/d.wav' }, duration: 62 }, {});
assert.deepEqual(mus, [{ url: 'https://v3b.fal.media/files/d.wav', kind: 'audio', seconds: 62 }]);
const tts = payloadMediaEntries('fal-ai/minimax/speech-02-hd', { audio: { url: 'https://v3b.fal.media/files/e.mp3' }, duration_ms: 2100 }, {});
assert.equal(tts[0].seconds, 2.1);

console.log('mediaInputs.selfcheck: ok');
