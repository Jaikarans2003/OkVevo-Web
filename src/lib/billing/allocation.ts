/**
 * Per-user anchored monthly allocation helpers.
 * Stripe-style month clamp: Jan 31 + 1 month → Feb 28/29.
 * Postgres port: nextAllocationDate is a plain Date (was Firestore Timestamp).
 */
import { isEntitled } from '@/lib/billing/entitlement';
import { toBillingPeriod } from '@/lib/billing/planChange';

/** Last-day clamp (Stripe billing-anchor convention). Months may be negative. */
export function addMonthsClamped(date: Date, months: number): Date {
    const out = new Date(date.getTime());
    out.setUTCDate(1);
    out.setUTCMonth(out.getUTCMonth() + months);
    const lastDay = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
    out.setUTCDate(Math.min(date.getUTCDate(), lastDay));
    return out;
}

/**
 * When the next plan credits are due. Counted back from the end of the paid period, never
 * forward from its start: Razorpay starts a period at the time of payment but ends it at
 * midnight in India, and a 31st would drift to the 28th. So a monthly plan is due exactly
 * when its period ends, and a yearly plan 11 times in between.
 */
export function nextAllocationAfter(
    after: Date,
    periodEnd: Date,
    billingCycle: string | null | undefined
): Date {
    if (toBillingPeriod(billingCycle) === 'annual') {
        for (let back = 12; back > 0; back--) {
            const due = addMonthsClamped(periodEnd, -back);
            if (due.getTime() > after.getTime()) return due;
        }
    }
    return periodEnd;
}

export type AllocationUserSlice = {
    planStatus?: string | null;
    creditsIncluded?: number;
    allocationBalance?: number;
    nextAllocationDate?: Date | null;
    currentPeriodEnd?: Date | null;
    billingCycle?: string | null;
};

export type AllocationRefreshPatch = {
    allocationBalance: number;
    nextAllocationDate: Date;
};

/**
 * If the plan is active, paid beyond now and due: SET allocationBalance once, however many
 * months were missed, and move nextAllocationDate past now. A period that is not paid gives
 * nothing: that is how a cancelled or smaller plan stops at the end of its cycle, also when
 * Razorpay's message is late. Never touches topUpBalance.
 */
export function refreshAllocationIfDue(
    user: AllocationUserSlice,
    now: Date = new Date()
): AllocationRefreshPatch | null {
    if (!isEntitled(user, now)) return null;
    const included = user.creditsIncluded;
    if (typeof included !== 'number' || !Number.isInteger(included) || included < 0) {
        return null;
    }

    const due = user.nextAllocationDate;
    if (!(due instanceof Date) || due.getTime() > now.getTime()) return null;

    return {
        allocationBalance: included,
        nextAllocationDate: nextAllocationAfter(now, user.currentPeriodEnd!, user.billingCycle),
    };
}
