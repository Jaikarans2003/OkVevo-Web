/**
 * Two-bucket FIFO reserve/reconcile + month clamp.
 * Run: npx tsx src/lib/gateway/reserve.selfcheck.ts
 */
import assert from 'node:assert/strict';

import {
  applyReconcile,
  applyRelease,
  applyReserve,
  omitUndefined,
  type JobRecord,
} from './reserve.ts';
import {
  addMonthsClamped,
  refreshAllocationIfDue,
} from '../billing/allocation.ts';

const uid = 'u1';

// Plan: alloc 100, topUp 50, spend 120 → 0 + 30
const fifo = applyReserve(
  { allocationBalance: 100, topUpBalance: 50 },
  undefined,
  120,
  uid,
  'openrouter'
);
assert.equal(fifo.ok, true);
if (!fifo.ok) throw new Error('unreachable');
assert.equal(fifo.balances.allocationBalance, 0);
assert.equal(fifo.balances.topUpBalance, 30);
assert.equal(fifo.job.heldAllocation, 100);
assert.equal(fifo.job.heldTopUp, 20);

const short = applyReserve(
  { allocationBalance: 10, topUpBalance: 5 },
  undefined,
  20,
  uid,
  'openrouter'
);
assert.equal(short.ok, false);

const dup = applyReserve(
  { allocationBalance: 100, topUpBalance: 50 },
  fifo.job,
  10,
  uid,
  'openrouter'
);
assert.equal(dup.ok, false);

const jobs = new Map<string, JobRecord>();
let balances = { allocationBalance: 50, topUpBalance: 0 };
const a = applyReserve(balances, jobs.get('a'), 40, uid, 'fal');
assert.equal(a.ok, true);
if (!a.ok) throw new Error('unreachable');
balances = a.balances;
jobs.set('a', a.job);
const b = applyReserve(balances, jobs.get('b'), 40, uid, 'fal');
assert.equal(b.ok, false);

assert.equal(applyReconcile(balances, a.job, 10).skipped, true);
const falSubmitted = { ...a.job, status: 'submitted' as const };
const settled = applyReconcile(balances, falSubmitted, 10);
assert.equal(settled.skipped, false);
if (settled.skipped) throw new Error('unreachable');
assert.equal(settled.debitAmount, 10);
// start 50, reserve 40 → alloc 10. actual 10: restore → 50, re-hold 10 → 40.
assert.equal(settled.balances.allocationBalance, 40);
assert.equal(settled.balances.topUpBalance, 0);

const over = applyReconcile(
  { allocationBalance: 0, topUpBalance: 10 },
  { ...falSubmitted, heldAllocation: 40, heldTopUp: 0 },
  55
);
assert.equal(over.skipped, false);
if (over.skipped) throw new Error('unreachable');
assert.equal(over.balances.allocationBalance, 0);
assert.equal(over.balances.topUpBalance, 0);
assert.equal(over.debitAmount, 55); // billed (job actualCredits)
assert.equal(over.walletDebit, 50); // credits taken from wallet
assert.equal(over.absorbed, 5); // OkVevo eats the shortfall
// creditLimit=0 stays byte-identical on balances
assert.equal(applyReconcile({ allocationBalance: 0, topUpBalance: 10 }, { ...falSubmitted, heldAllocation: 40, heldTopUp: 0 }, 55, 0).absorbed, 5);

const released = applyRelease(
  { allocationBalance: 0, topUpBalance: 30 },
  fifo.job
);
assert.equal(released.skipped, false);
if (released.skipped) throw new Error('unreachable');
assert.equal(released.balances.allocationBalance, 100);
assert.equal(released.balances.topUpBalance, 50);

const already = { ...a.job, status: 'settled' as const };
assert.equal(applyReconcile(balances, already, 5).skipped, true);
assert.equal(applyRelease(balances, already).skipped, true);
assert.equal(applyReconcile(balances, { ...a.job, status: 'released' }, 10).skipped, true);
assert.equal(applyReconcile(balances, { ...a.job, status: 'queued' }, 10).skipped, true);
assert.equal(applyReconcile(balances, { ...a.job, status: 'dispatching' }, 10).skipped, true);
assert.equal(applyRelease({ allocationBalance: 0, topUpBalance: 0 }, { ...a.job, status: 'released' }).skipped, true);

const zero = applyReserve(
  { allocationBalance: 5, topUpBalance: 0 },
  undefined,
  0,
  uid,
  'tavily'
);
assert.equal(zero.ok, true);

const falTxn = omitUndefined({
  uid,
  type: 'debit',
  amount: 12,
  provider: 'fal',
  model: 'fal-ai/flux-2/klein/9b',
  promptTokens: undefined,
  completionTokens: undefined,
  costUsd: 0.012,
});
assert.equal('promptTokens' in falTxn, false);
assert.equal('completionTokens' in falTxn, false);
assert.ok(Object.values(falTxn).every((v) => v !== undefined));

// addMonthsClamped: Jan 31 → Feb 28 (non-leap)
const jan31 = new Date(Date.UTC(2025, 0, 31, 12, 0, 0));
const feb = addMonthsClamped(jan31, 1);
assert.equal(feb.getUTCFullYear(), 2025);
assert.equal(feb.getUTCMonth(), 1);
assert.equal(feb.getUTCDate(), 28);

const jan31Leap = new Date(Date.UTC(2024, 0, 31));
const febLeap = addMonthsClamped(jan31Leap, 1);
assert.equal(febLeap.getUTCDate(), 29);

// due-gate: not due → null (no double SET)
const notDue = refreshAllocationIfDue(
  {
    planStatus: 'active',
    creditsIncluded: 20000,
    nextAllocationDate: new Date(Date.now() + 86400000),
  },
  new Date()
);
assert.equal(notDue, null);

const due = refreshAllocationIfDue(
  {
    planStatus: 'active',
    creditsIncluded: 20000,
    nextAllocationDate: new Date(Date.now() - 1000),
    currentPeriodEnd: new Date(Date.now() + 86400000),
  },
  new Date()
);
assert.ok(due);
assert.equal(due!.allocationBalance, 20000);
assert.ok(due!.nextAllocationDate.getTime() > Date.now());

const inactive = refreshAllocationIfDue(
  {
    planStatus: 'halted',
    creditsIncluded: 20000,
    nextAllocationDate: new Date(Date.now() - 1000),
    currentPeriodEnd: new Date(Date.now() + 86400000),
  },
  new Date()
);
assert.equal(inactive, null);

// Test 2 (plan §9): creditLimit=0 reproduces every existing reserve/reconcile result.
{
  const cases: Array<() => void> = [
    () => {
      const a = applyReserve(
        { allocationBalance: 100, topUpBalance: 50 },
        undefined,
        120,
        uid,
        'openrouter'
      );
      const b = applyReserve(
        { allocationBalance: 100, topUpBalance: 50 },
        undefined,
        120,
        uid,
        'openrouter',
        0
      );
      assert.deepEqual(a, b);
    },
    () => {
      const a = applyReserve(
        { allocationBalance: 10, topUpBalance: 5 },
        undefined,
        20,
        uid,
        'openrouter'
      );
      const b = applyReserve(
        { allocationBalance: 10, topUpBalance: 5 },
        undefined,
        20,
        uid,
        'openrouter',
        0
      );
      assert.deepEqual(a, b);
    },
    () => {
      const job = (
        applyReserve(
          { allocationBalance: 100, topUpBalance: 50 },
          undefined,
          120,
          uid,
          'openrouter'
        ) as Extract<ReturnType<typeof applyReserve>, { ok: true }>
      ).job;
      assert.deepEqual(
        applyReserve({ allocationBalance: 100, topUpBalance: 50 }, job, 10, uid, 'openrouter'),
        applyReserve({ allocationBalance: 100, topUpBalance: 50 }, job, 10, uid, 'openrouter', 0)
      );
    },
    () => {
      const start = { allocationBalance: 50, topUpBalance: 0 };
      const a = applyReserve(start, undefined, 40, uid, 'fal');
      const b = applyReserve(start, undefined, 40, uid, 'fal', 0);
      assert.deepEqual(a, b);
      if (!a.ok || !b.ok) throw new Error('unreachable');
      assert.deepEqual(
        applyReserve(a.balances, a.job, 40, uid, 'fal'),
        applyReserve(b.balances, b.job, 40, uid, 'fal', 0)
      );
      const submitted = { ...a.job, status: 'submitted' as const };
      assert.deepEqual(
        applyReconcile(a.balances, submitted, 10),
        applyReconcile(b.balances, submitted, 10, 0)
      );
      assert.deepEqual(
        applyReconcile(
          { allocationBalance: 0, topUpBalance: 10 },
          { ...submitted, heldAllocation: 40, heldTopUp: 0 },
          55
        ),
        applyReconcile(
          { allocationBalance: 0, topUpBalance: 10 },
          { ...submitted, heldAllocation: 40, heldTopUp: 0 },
          55,
          0
        )
      );
    },
    () => {
      assert.deepEqual(
        applyReserve({ allocationBalance: 5, topUpBalance: 0 }, undefined, 0, uid, 'tavily'),
        applyReserve({ allocationBalance: 5, topUpBalance: 0 }, undefined, 0, uid, 'tavily', 0)
      );
    },
  ];
  for (const run of cases) run();
}

// Prepaid child org (2b-a): sponsored may go negative up to creditLimit; top_up stays >= 0.
const prepaidOk = applyReserve(
  { allocationBalance: 0, topUpBalance: 0, sponsoredBalance: 0 },
  undefined,
  50,
  uid,
  'openrouter',
  100
);
assert.equal(prepaidOk.ok, true);
if (!prepaidOk.ok) throw new Error('unreachable');
assert.equal(prepaidOk.balances.topUpBalance, 0);
assert.equal(prepaidOk.balances.sponsoredBalance, -50);
assert.equal(prepaidOk.job.heldSponsored, 50);

const prepaidCap = applyReserve(
  { allocationBalance: 0, topUpBalance: 0, sponsoredBalance: 0 },
  undefined,
  101,
  uid,
  'openrouter',
  100
);
assert.equal(prepaidCap.ok, false);

// Spend order: allocation → topUp → sponsored
const three = applyReserve(
  { allocationBalance: 10, topUpBalance: 20, sponsoredBalance: 100 },
  undefined,
  40,
  uid,
  'openrouter'
);
assert.equal(three.ok, true);
if (!three.ok) throw new Error('unreachable');
assert.equal(three.job.heldAllocation, 10);
assert.equal(three.job.heldTopUp, 20);
assert.equal(three.job.heldSponsored, 10);
assert.equal(three.balances.sponsoredBalance, 90);

const settleNeg = applyReconcile(
  { allocationBalance: 0, topUpBalance: 0, sponsoredBalance: -20 },
  {
    uid,
    provider: 'openrouter',
    estimatedCredits: 50,
    status: 'reserved',
    heldAllocation: 0,
    heldTopUp: 0,
    heldSponsored: 50,
  },
  50,
  100
);
assert.equal(settleNeg.skipped, false);
if (settleNeg.skipped) throw new Error('unreachable');
assert.equal(settleNeg.balances.topUpBalance, 0);
assert.equal(settleNeg.balances.sponsoredBalance, -20);
assert.equal(settleNeg.walletDebit, 50);
assert.equal(settleNeg.absorbed, 0);

console.log('reserve.selfcheck: ok');
