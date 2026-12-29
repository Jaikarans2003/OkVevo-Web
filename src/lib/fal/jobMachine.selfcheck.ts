/**
 * Fal job transitions, and a refusal against an unclear answer.
 * Run: npx tsx src/lib/fal/jobMachine.selfcheck.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  canTransition,
  classifySubmitResult,
  falOutcome,
  retryAfterMs,
} from '@/lib/fal/jobMachine';

assert.equal(canTransition('queued', 'dispatching'), true);
assert.equal(canTransition('queued', 'released'), true);
assert.equal(canTransition('queued', 'unknown'), true);
assert.equal(canTransition('dispatching', 'submitted'), true);
assert.equal(canTransition('dispatching', 'queued'), true);
assert.equal(canTransition('dispatching', 'unknown'), true);
assert.equal(canTransition('dispatching', 'released'), true);
assert.equal(canTransition('submitted', 'settled'), true);
assert.equal(canTransition('submitted', 'released'), true);
assert.equal(canTransition('released', 'submitted'), false);
assert.equal(canTransition('released', 'settled'), false);
assert.equal(canTransition('released', 'dispatching'), false);
assert.equal(canTransition('unknown', 'submitted'), false);
assert.equal(canTransition('unknown', 'released'), true);
assert.equal(canTransition('unknown', 'queued'), false);
assert.equal(canTransition('unknown', 'settled'), false);
assert.equal(canTransition('settled', 'released'), false);
assert.equal(canTransition('queued', 'submitted'), false);
assert.equal(canTransition('queued', 'settled'), false);

assert.equal(classifySubmitResult({ threw: false, httpStatus: 429 }), 'retry');
assert.equal(classifySubmitResult({ threw: false, httpStatus: 503, hasRetryAfter: true }), 'retry');
assert.equal(classifySubmitResult({ threw: false, httpStatus: 503 }), 'ambiguous');
for (const s of [500, 502, 504]) {
  assert.equal(classifySubmitResult({ threw: false, httpStatus: s, hasRetryAfter: true }), 'ambiguous');
}
assert.equal(classifySubmitResult({ threw: false, httpStatus: 408 }), 'ambiguous');
for (const s of [400, 401, 403, 422]) {
  assert.equal(classifySubmitResult({ threw: false, httpStatus: s, hasRetryAfter: true }), 'reject');
}
assert.equal(classifySubmitResult({ threw: true }), 'ambiguous');
assert.equal(classifySubmitResult({ threw: false, httpStatus: undefined }), 'ambiguous');
assert.equal(
  classifySubmitResult({ threw: false, httpStatus: 200, hasRequestId: false }),
  'ambiguous'
);
assert.equal(
  classifySubmitResult({ threw: false, httpStatus: 200, hasRequestId: true }),
  'accepted'
);

assert.equal(retryAfterMs('2', 0), 2000);
assert.equal(retryAfterMs('bad', 0), null);
const now = 1_700_000_000_000;
assert.equal(retryAfterMs(new Date(now + 5000).toUTCString(), now), 5000);

assert.equal(falOutcome({ status: 'IN_PROGRESS' }), 'pending');
assert.equal(falOutcome({ status: 'IN_QUEUE' }), 'pending');
assert.equal(falOutcome({ status: 'COMPLETED' }), 'success');
assert.equal(falOutcome({ status: 'COMPLETED', error_type: 'client_cancelled' }), 'failed');
assert.equal(falOutcome({ status: 'COMPLETED', error: 'boom' }), 'failed');
assert.equal(falOutcome({ status: 'CANCELLED' }), 'failed');
assert.equal(falOutcome({ status: 'CANCELLATION_REQUESTED' }), 'pending');
assert.equal(falOutcome(null), 'pending');

// A user's own 402 (InsufficientCreditsError) must not alert the team.
const handleQueueSrc = readFileSync(path.join(import.meta.dirname, 'handleQueue.ts'), 'utf8');
const creditsCatch = handleQueueSrc.match(
  /if \(err instanceof InsufficientCreditsError\) \{[\s\S]*?\n {4}\}/
);
assert.ok(creditsCatch, 'handleSubmit still maps InsufficientCreditsError');
assert.match(creditsCatch[0], /mediaErrorResponse\('insufficient_credits'\)/);
assert.doesNotMatch(creditsCatch[0], /sendOpsAlert|alertFal/);

console.log('jobMachine.selfcheck: ok');
