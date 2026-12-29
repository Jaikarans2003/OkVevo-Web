// Wire Cloud Scheduler daily ~00:10 UTC → POST this URL with Authorization: Bearer CRON_SECRET
// Also runs 1-year additional-credit expiry (plan §5.2) — no separate scheduler job.
// Starts with the comparison of every plan with Razorpay, so credits go only to plans that are really paid.

import { NextRequest, NextResponse } from 'next/server';

import { env } from '@/config/env';
import { refreshAllocationIfDue } from '@/lib/billing/allocation';
import { comparePlansWithRazorpay } from '@/lib/billing/comparePlans';
import { cancelReplacedPlan, listUncancelledReplacedPlans } from '@/lib/billing/replacedPlan';
import { sql } from '@/lib/db/client';
import { withTx } from '@/lib/db/tx';
import { billingRowToData } from '@/lib/db/wallet';
import { grantCredits } from '@/lib/gateway/debit';
import {
  expireAllocationLotsForWallet,
  listWalletsWithDueAllocationLots,
} from '@/lib/billing/expireAllocationLots';
import {
  expireAdditionalForWallet,
  listWalletsWithDueAdditional,
} from '@/lib/orgs/expireAdditional';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
    const secret = env.cronSecret;
    const authHeader = request.headers.get('authorization') || '';
    const token = /^Bearer\s+(\S+)/i.exec(authHeader.trim())?.[1];
    if (!secret || !token || token !== secret) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const now = new Date();
    let scanned = 0;
    let refreshed = 0;
    let expiredWallets = 0;
    let expiredCredits = 0;
    let expiredAllocLots = 0;

    // One broken wallet must not keep the others from their credits. The run then answers 500,
    // so it shows as failed; running it again is always safe.
    const failed: string[] = [];
    const each = async (billingAccountId: string, work: () => Promise<void>) => {
        try {
            await work();
        } catch (err) {
            failed.push(billingAccountId);
            console.error(`allocation-refresh failed for wallet ${billingAccountId}:`, err);
        }
    };

    // --- messages from Razorpay that never arrived ---
    let correctedPlans = 0;
    try {
        const plans = await comparePlansWithRazorpay();
        correctedPlans = plans.corrected;
        failed.push(...plans.failed);
    } catch (err) {
        failed.push('razorpay');
        console.error('allocation-refresh: plans not compared with Razorpay:', err);
    }

    // --- 1-year additional expiry (before allocation SET so balance is current) ---
    const dueWalletIds = await listWalletsWithDueAdditional(sql, now);
    for (const billingAccountId of dueWalletIds) {
        await each(billingAccountId, async () => {
            const result = await withTx((tx) => expireAdditionalForWallet(tx, billingAccountId, now));
            if (result.expired > 0) {
                expiredWallets++;
                expiredCredits += result.expired;
            }
        });
    }

    // --- allocation lot expiry (cancelled plan end; per-lot expires_at) ---
    const dueAllocWallets = await listWalletsWithDueAllocationLots(sql, now);
    for (const billingAccountId of dueAllocWallets) {
        await each(billingAccountId, async () => {
            const result = await withTx((tx) =>
                expireAllocationLotsForWallet(tx, billingAccountId, now)
            );
            expiredAllocLots += result.expired;
        });
    }

    // ponytail: no Firestore-API page limit on Postgres — one query over the
    // (bounded, paying-user-sized) due set, not a 200-row keyset cursor.
    const rows = await sql`
        select * from billing_accounts
        where plan_status = 'active' and next_allocation_date <= ${now} and current_period_end > ${now}
    `;
    for (const row of rows) {
        scanned++;
        const user = billingRowToData(row as Record<string, unknown>);
        if (!user) continue;
        const patch = refreshAllocationIfDue(user, now);
        if (!patch) continue;

        // Amount, dates and subscription are read again from the locked wallet in grantCredits.
        await each(user.id, async () => {
            await grantCredits({
                billingAccountId: user.id,
                amount: patch.allocationBalance,
                reason: 'cron.allocation_refresh',
                bucket: 'allocation',
                requestId: `cron_alloc_${user.ownerUserId ?? user.id}_${patch.nextAllocationDate.getTime()}`,
            });
            refreshed++;
        });
    }

    // --- plans that were replaced but could not be cancelled at Razorpay ---
    for (const plan of await listUncancelledReplacedPlans()) {
        await each(plan.billingAccountId ?? plan.oldSubId, async () => {
            if ((await cancelReplacedPlan(plan)) === 'failed') throw new Error(`old plan ${plan.oldSubId} not cancelled`);
        });
    }

    return NextResponse.json({
        refreshed,
        scanned,
        expiredWallets,
        expiredCredits,
        expiredAllocLots,
        correctedPlans,
        failed: failed.length,
    }, { status: failed.length ? 500 : 200 });
}
