/**
 * Image submits request Fal's checker off; video is left alone.
 * Run: npx tsx src/lib/fal/safety.selfcheck.ts
 */
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { applyFalSafetyOff } from './safety.ts';

const klein = applyFalSafetyOff('fal-ai/flux-2/klein/9b', {
  prompt: 'a cat',
  enable_safety_checker: true,
});
assert.equal(klein.enable_safety_checker, false);
assert.equal(klein.prompt, 'a cat');

const banana = applyFalSafetyOff('fal-ai/nano-banana-pro', {
  prompt: 'a cat',
  safety_tolerance: '4',
});
assert.equal(banana.safety_tolerance, '6');
assert.equal(banana.enable_safety_checker, undefined);

const veo = applyFalSafetyOff('fal-ai/veo3.1', { prompt: 'a clip', duration: 8 });
assert.deepEqual(veo, { prompt: 'a clip', duration: 8 });

// No vendor key is ever written into the source.
const src = path.join(import.meta.dirname, '..', '..');
const files = globSync('**/*.{ts,tsx,js,mjs,py,json}', { cwd: src });
assert.ok(files.length > 0, 'key scan found no files');
for (const file of files) {
  assert.doesNotMatch(readFileSync(path.join(src, file), 'utf8'), /FAL_(?:KEY|API_KEY)\s*=\s*['"][A-Za-z0-9][^'"]{6,}['"]/, file);
}

console.log('safety.selfcheck: ok');
