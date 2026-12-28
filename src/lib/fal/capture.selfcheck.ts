/**
 * Capture charge + applyCapture vectors. No live Fal.
 * Run: npx tsx src/lib/fal/capture.selfcheck.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { applyCapture, applyReconcile, applyReserve } from '@/lib/gateway/reserve';
import { creditsFromUsd } from '@/lib/gateway/pricing';
import {
  billFor,
  billingEventsFrom,
  CAPTURE_INTERVAL_CRON,
  captureCharge,
  captureLagMs,
  eventCostUsd,
  falCreditsFromUsd,
  fullPriceUsd,
  MEDIA_CAPTURE_TIMEOUT_MS,
  pickEvent,
  shouldSetCapturedFalse,
} from '@/lib/fal/capture';

// Live response shape (okvevo-testing, 2026-10-12, G3 job 1).
const live = {
  billing_events: [
    { timestamp: '2026-10-12T17:22:12.878305000Z', cost_total: 0.006, request_id: '01a13122-c0c8-7e52-8f6b-b48e9b5b40ab' },
  ],
  next_cursor: null,
  has_more: false,
};
assert.equal(pickEvent(billingEventsFrom(live), '01a13122-c0c8-7e52-8f6b-b48e9b5b40ab')?.cost_total, 0.006);
assert.deepEqual(billingEventsFrom({ items: live.billing_events }), []);
assert.deepEqual(billingEventsFrom(null), []);

const ev = pickEvent(
  [
    { request_id: 'other', cost_total: 9 },
    { request_id: 'abc', cost_total: 0.4, timestamp: '2026-10-10T00:10:00Z' },
  ],
  'abc'
);
assert.equal(ev?.cost_total, 0.4);
assert.equal(pickEvent([{ request_id: 'abc', cost_total: 0 }], 'abc'), null);
assert.equal(pickEvent([{ request_id: 'abc', cost_total: -1 }], 'abc'), null);
// Decimal-string and nano-USD amounts.
assert.equal(eventCostUsd({ cost_total: '0.25' }), 0.25);
assert.equal(eventCostUsd({ cost_estimate_nano_usd: '70000000' }), 0.07);
assert.equal(eventCostUsd({ cost_total: '0', cost_estimate_nano_usd: 0 }), 0);
// The bill is what we pay. If it ever names the price before a sale, that is kept next to it.
assert.equal(eventCostUsd({ cost_subtotal: 0.5, cost_total: 0.35 }), 0.35);
assert.equal(eventCostUsd({ cost_subtotal: 0.35, cost_total: null }), 0.35);
const shown = billFor([{ request_id: 'a', cost_subtotal: 0.5, cost_total: 0.35 }], 'a');
assert.deepEqual([shown.costUsd, shown.listUsd], [0.35, 0.5]);
// One request can be billed in parts.
const parts = billFor([{ request_id: 'a', cost_total: 0.4 }, { request_id: 'b', cost_total: 9 }, { request_id: 'a', cost_total: 0.25 }, { request_id: 'a', cost_total: 0 }], 'a');
assert.deepEqual([parts.costUsd, parts.listUsd], [0.65, 0.65]);
assert.equal(billFor([], 'a').costUsd, 0);
// The price before a sale, from fal's free estimate. Its bill says $0.16 and nothing about the sale.
const say = (listUsd: number, percentDiscount: number | null, confidence: 'exact' | 'approximate' = 'exact') => ({ costUsd: null, listUsd, percentDiscount, confidence });
const full = (ours: number, estimate: Parameters<typeof fullPriceUsd>[0]['estimate'], paidUsd = 0.16) => fullPriceUsd({ paidUsd, ours, estimate });
assert.equal(full(0.32, say(0.32, 50)), 0.32);
assert.equal(full(0.6, say(0.32, 50)), 0.32);
assert.equal(full(0.32, say(0.32, 0)), 0.32, 'the sale ended before we asked');
assert.equal(full(0.32, say(0.32, 50), 0.32), 0.32, 'the sale began after the job');
assert.equal(full(0.24, say(0.32, 50), 0.12), 0.24, 'three of four pictures came: the bill counts them');
assert.equal(full(0.6, say(0.9, 50, 'approximate')), 0.32, 'tokens: the discount of the estimate, the use of the bill');
assert.equal(full(0.32, say(0.32, null)), 0.32, 'discount unknown, full price exact');
assert.equal(full(0.32, say(0.32, null, 'approximate')), null);
assert.equal(full(0.32, null), null);
assert.ok(pickEvent([{ request_id: 'abc', cost_total: '0.4' }], 'abc'));

assert.equal(shouldSetCapturedFalse({ provider: 'fal', status: 'settled' }), true);
assert.equal(shouldSetCapturedFalse({ provider: 'openrouter', status: 'settled' }), false);
assert.equal(shouldSetCapturedFalse({ provider: 'fal', status: 'reserved' }), false);
assert.equal(shouldSetCapturedFalse({ provider: 'fal', status: 'settled', captured: false }), false);
assert.equal(shouldSetCapturedFalse({ provider: 'fal', status: 'settled', captured: true }), false);
assert.equal(shouldSetCapturedFalse(undefined), false);
const backfillSrc = readFileSync(
  path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'backfill-captured-false.ts'),
  'utf8'
);
assert.ok(backfillSrc.includes("where('provider', '==', 'fal')"), 'backfill must filter provider == fal');
assert.ok(backfillSrc.includes('runTransaction'), 'backfill must re-read inside a transaction');
assert.ok(backfillSrc.includes('shouldSetCapturedFalse'), 'backfill must skip when captured is already set');
assert.equal(backfillSrc.includes('db.batch('), false, 'backfill must not batch-write over a newer captured flag');

const jobSrc = readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'fal-capture-job.ts'), 'utf8');
assert.ok(jobSrc.includes('g.captured = false'), 'capture job must query uncaptured rows');
assert.ok(!jobSrc.includes('firebase-admin'), 'capture job reads Postgres, not Firestore');
assert.ok(jobSrc.includes("coalesce(m.vendor, 'fal') = 'fal'"), 'Higgsfield jobs never enter Fal capture');
assert.ok(jobSrc.includes('estimate'), 'capture job must ask the price before a vendor sale');
assert.ok(jobSrc.includes('captureCreditsOn'), 'capture job must re-read the job via captureCreditsOn');
assert.ok(jobSrc.includes('billingEventsFrom(await res.json())'), 'capture job must parse billing_events');
// The image runs dist/capture.mjs; an argv-name guard silently skipped main() there.
assert.ok(/^main\(\)\.catch/m.test(jobSrc), 'capture job must call main() unconditionally');
const infraSrc = readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'media-infra.sh'), 'utf8');
assert.ok(infraSrc.includes('must be exactly'), 'billing-key IAM must require an exact accessor set');

assert.equal(falCreditsFromUsd(0.4), creditsFromUsd(0.4).credits);
assert.equal(falCreditsFromUsd(0), 0);

const under = captureCharge(0.4, 1000);
assert.equal(under.falCredits, creditsFromUsd(0.4).credits);
assert.equal(under.finalCredits, under.falCredits);
assert.equal(under.overReserve, false);

const over = captureCharge(10, 100);
assert.equal(over.finalCredits, 100);
assert.equal(over.overReserve, true);
assert.ok(over.falCredits > 100);

// v1.0.1 fal jobs capture at the markup from media_pricing_settings, passed in by the capture job.
const marked = captureCharge(0.4, 1000, 1200);
assert.deepEqual(marked, { falCredits: 1200, finalCredits: 1000, overReserve: true });
const job = readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'fal-capture-job.ts'), 'utf8');
assert.ok(/captureCharge\(costUsd, hold, \(await legacyMediaCredits\(costUsd\)\)\.credits\)/.test(job), 'capture job uses the settings markup');

const reserved = applyReserve(
  { allocationBalance: 2000, topUpBalance: 0 },
  undefined,
  1000,
  'u',
  'fal'
);
assert.equal(reserved.ok, true);
if (!reserved.ok) throw new Error('unreachable');
const settled = applyReconcile(reserved.balances, { ...reserved.job, status: 'submitted' }, 800);
assert.equal(settled.skipped, false);
if (settled.skipped) throw new Error('unreachable');

const captured = applyCapture(
  settled.balances,
  { ...reserved.job, status: 'settled', settledCredits: 800, heldAllocation: 800, heldTopUp: 0 },
  600
);
assert.equal(captured.skipped, false);
if (captured.skipped) throw new Error('unreachable');
assert.equal(captured.refund, 200);
assert.equal(captured.settledCredits, 600);
assert.equal(captured.overReserve, false);
assert.equal(captured.balances.allocationBalance, settled.balances.allocationBalance + 200);

const again = applyCapture(captured.balances, { ...reserved.job, status: 'settled', captured: true }, 600);
assert.equal(again.skipped, true);

const absorb = applyCapture(
  settled.balances,
  { ...reserved.job, status: 'settled', settledCredits: 800, heldAllocation: 800, heldTopUp: 0 },
  5000
);
assert.equal(absorb.skipped, false);
if (absorb.skipped) throw new Error('unreachable');
assert.equal(absorb.overReserve, true);
assert.equal(absorb.settledCredits, 800);
assert.equal(absorb.refund, 0);

assert.equal(captureLagMs(Date.parse('2026-10-10T00:00:00Z'), '2026-10-10T00:12:00Z'), 12 * 60 * 1000);

// Cadence: media-infra.sh (run by ops-billing-finish.sh) schedules the capture job at the code's
// interval, and the media give-up stays ≥ 2× the measured billing-events lag p95 (25 min).
assert.ok(readFileSync(path.join(process.cwd(), 'scripts/media-infra.sh'), 'utf8').includes(CAPTURE_INTERVAL_CRON), 'capture timer');
assert.ok(MEDIA_CAPTURE_TIMEOUT_MS >= 2 * 25 * 60 * 1000);

console.log('capture.selfcheck: ok');
