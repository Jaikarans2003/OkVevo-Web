/**
 * Pinned schemas and their drift check. Run: npx tsx src/lib/fal/falSchema.selfcheck.ts
 */
import assert from 'node:assert/strict';

import { PINNED_SCHEMAS, schemaDrift } from './falSchema.ts';

for (const id of Object.keys(PINNED_SCHEMAS)) {
  const pinned = PINNED_SCHEMAS[id];
  assert.ok(pinned, `pinned schema missing for ${id}`);
  assert.equal(pinned.endpoint_id, id);
  assert.ok(!Number.isNaN(Date.parse(pinned.fetched_at)), `${id} fetched_at`);
}

// Drift: required or enum change = HIGH; other input change = INFO.
const base = PINNED_SCHEMAS['minimax/h3-max/text-to-video'].openapi;
const clone = () => JSON.parse(JSON.stringify(base)) as typeof base;
assert.deepEqual(schemaDrift('minimax/h3-max/text-to-video', base, clone()), []);
const enumChanged = clone();
(enumChanged.components.schemas.H3MaxTextToVideoInput.properties as Record<string, { enum?: string[] }>).resolution.enum = ['480P', '768P'];
assert.equal(schemaDrift('minimax/h3-max/text-to-video', base, enumChanged)[0]?.level, 'HIGH');
const requiredChanged = clone();
(requiredChanged.components.schemas.H3MaxTextToVideoInput.required as string[]).push('seed');
assert.equal(schemaDrift('minimax/h3-max/text-to-video', base, requiredChanged)[0]?.level, 'HIGH');
const described = clone();
(described.components.schemas.H3MaxTextToVideoInput.properties as Record<string, { description?: string }>).prompt.description = 'x';
assert.deepEqual(
  schemaDrift('minimax/h3-max/text-to-video', base, described).map((l) => l.level),
  ['INFO']
);
const outputOnly = clone();
outputOnly.components.schemas.QueueStatus = { type: 'object' };
assert.deepEqual(schemaDrift('minimax/h3-max/text-to-video', base, outputOnly), [], 'non-input change is ignored');

console.log('falSchema.selfcheck ok');
