/**
 * Cloned voices on record: which count, and the expire window. No database.
 * Run: npx tsx src/lib/fal/voiceOwnership.selfcheck.ts
 */
import assert from 'node:assert/strict';

import {
  countVoiceStats,
  expiresWithin1Day,
  isVoiceTombstoned,
  voiceDocId,
  VOICE_RETAIN_MS,
} from './voiceOwnership.ts';

assert.equal(isVoiceTombstoned({ status: 'deleted' }), true);
assert.equal(isVoiceTombstoned({ status: 'active' }), false);

const now = Date.parse('2026-10-10T12:00:00Z');
const unused = (ageMs: number) => ({
  cloned_at: new Date(now - ageMs).toISOString(),
  used_in_tts_at: null as string | null,
});
assert.equal(expiresWithin1Day(unused(6.5 * 86400000), now), true);
assert.equal(expiresWithin1Day(unused(5 * 86400000), now), false);
assert.equal(expiresWithin1Day(unused(VOICE_RETAIN_MS + 1000), now), false);
assert.equal(
  expiresWithin1Day({ cloned_at: unused(6.5 * 86400000).cloned_at, used_in_tts_at: '2026-10-09T00:00:00Z' }, now),
  false
);

const stats = countVoiceStats(
  [
    unused(6.5 * 86400000),
    unused(2 * 86400000),
    { cloned_at: unused(6.5 * 86400000).cloned_at, used_in_tts_at: 'x' },
    { ...unused(6.5 * 86400000), status: 'deleted' },
  ],
  now
);
assert.equal(stats.cloned, 3);
assert.equal(stats.expiringWithin1Day, 1);
assert.equal(expiresWithin1Day({ ...unused(6.5 * 86400000), status: 'deleted' }, now), false);

assert.equal(voiceDocId('cloned-hero-1'), Buffer.from('cloned-hero-1', 'utf8').toString('base64url'));
assert.notEqual(voiceDocId('a'), voiceDocId('b'));

console.log('voiceOwnership.selfcheck: ok');
