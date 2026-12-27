/**
 * Spend-guard ordering selfcheck: handleSubmit refuses a job without a price, over the
 * per-job cap or above the approved price before it holds any credits, and the quote route
 * never reserves or debits. The behaviour is in src/lib/media/replies.ledgercheck.ts; this
 * pins the order. Run: npx tsx src/lib/fal/spendGuard.selfcheck.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const queueSrc = readFileSync(path.join(import.meta.dirname, 'handleQueue.ts'), 'utf8');

const submitStart = queueSrc.indexOf('async function handleSubmit');
const submitEnd = queueSrc.indexOf('export async function reserveMediaRun');
assert.ok(submitStart >= 0 && submitEnd > submitStart, 'handleSubmit not found');
const submitBody = queueSrc.slice(submitStart, submitEnd);
const at = (text: string) => {
  const i = submitBody.indexOf(text);
  assert.ok(i >= 0, `handleSubmit lost: ${text}`);
  return i;
};

const reserveIdx = at('reserveMediaRun({');
const hashIdx = at('clientRequestHash(modelId, args)');
const peekIdx = at('peekFalRun(');
assert.ok(hashIdx < at('resolveUploadRefs('), 'signed URLs are minted only after the client request hash');
assert.ok(hashIdx < peekIdx && peekIdx < at('MAX_JOB_CREDITS'), 'an idempotency replay is answered before any new check');
assert.ok(at('no positive price') < reserveIdx, 'a job without a price must refuse before the hold');
assert.ok(at('quote.holdCredits > MAX_JOB_CREDITS') < reserveIdx, 'the per-job cap must refuse before the hold');
assert.ok(at('quote.holdCredits > approved') < reserveIdx, 'a price above the approved one must refuse before the hold');
at("placement === 'queued'");
at('await alertDailySpend(');
assert.ok(queueSrc.includes("condition: 'daily-spend'"), 'daily spend alert condition missing');
assert.equal(submitBody.includes('dramaKillSwitchDisabled'), false, 'kill switch must be gone');
assert.equal(submitBody.includes('breakerDecision'), false, 'daily spend breaker must be gone');
assert.equal(submitBody.includes('DailySpendLimitError'), false, 'daily spend breaker must be gone');
assert.ok(!submitBody.includes('reserveCredits('), 'a metered submit must require a run_id hold');
assert.ok(!submitBody.includes('rateCardEntry'), 'handleSubmit must not use rateCardEntry');

// The quote route is read-only: no reserve/debit/reconcile imports at all.
const quoteSrc = readFileSync(
  path.join(import.meta.dirname, '..', '..', 'app', 'api', 'gateway', 'media', 'quote', 'route.ts'),
  'utf8'
);
for (const forbidden of ['reserveCredits', 'reserveFalRun', 'reserveMediaRun', 'reconcileCredits', 'releaseCredits', 'patchGatewayJob']) {
  assert.ok(!quoteSrc.includes(forbidden), `quote route must stay read-only — found ${forbidden}`);
}
const queueRoute = readFileSync(
  path.join(import.meta.dirname, '..', '..', 'app', 'api', 'gateway', 'media', 'queue', '[...path]', 'route.ts'),
  'utf8'
);
for (const src of [quoteSrc, queueRoute]) assert.ok(src.includes('quoteProduct('), 'quote and submit use the same calculator');

console.log('spendGuard.selfcheck: ok');
