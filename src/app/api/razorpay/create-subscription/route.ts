import { NextRequest, NextResponse } from 'next/server';
import Razorpay from 'razorpay';
import {
    RAZORPAY_CONFIG,
    getPlanDetailsByPeriod,
    getRazorpayPlanId,
    isBillingCurrency,
    isSelfServePlanType,
    parseBillingCurrency,
    type BillingCurrency,
    type BillingPeriod,
    type SelfServePlanType,
} from '@/config/razorpay';
import { isEntitled } from '@/lib/billing/entitlement';
import { isSamePlan } from '@/lib/billing/planChange';
import { isTerminalPlanStatus, loadBillingSoTByAccountId } from '@/lib/billing/userSoT';
import { sql } from '@/lib/db/client';
import { upsertRazorpaySubscription } from '@/lib/db/wallet';
import { uidFromIdToken } from '@/lib/gateway/auth';
import {
    childPurchaseResponse,
    orgPublicIdFromRequest,
    rejectChildOrgPurchase,
    resolvePayingWallet,
} from '@/lib/orgs/orgContext';

/**
 * Create Razorpay Subscription
 * POST /api/razorpay/create-subscription
 *
 * uid comes from the verified ID token — never from the body.
 */
export async function POST(request: NextRequest) {
    const user = await uidFromIdToken(request);
    if (!user) {
        return NextResponse.json(
            { success: false, error: 'Unauthorized' },
            { status: 401 }
        );
    }

    const paying = await resolvePayingWallet(sql, {
        userId: user.uid,
        orgPublicId: orgPublicIdFromRequest(request),
        email: user.email,
    });
    if (!paying.ok) {
        return NextResponse.json(
            { success: false, error: paying.code, code: paying.code },
            { status: paying.status }
        );
    }

    const childBlock = await rejectChildOrgPurchase(sql, {
        req: request,
        userId: user.uid,
        email: user.email,
    });
    if (childBlock.blocked) {
        const r = childPurchaseResponse(childBlock);
        return NextResponse.json(r.body, { status: r.status });
    }

    try {
        const body = await request.json();
        const { planType, billingPeriod = 'monthly', couponCode, currency: currencyRaw } = body;
        const userId = user.uid;
        const userEmail = user.email;
        const userName = user.name;

        if (!planType) {
            return NextResponse.json(
                { success: false, error: 'Missing required field: planType' },
                { status: 400 }
            );
        }

        if (!isSelfServePlanType(planType)) {
            return NextResponse.json(
                { success: false, error: 'Invalid plan type. Must be "starter", "pro", or "max"' },
                { status: 400 }
            );
        }

        if (billingPeriod !== 'monthly' && billingPeriod !== 'annual') {
            return NextResponse.json(
                { success: false, error: 'Invalid billing period. Must be "monthly" or "annual"' },
                { status: 400 }
            );
        }

        if (currencyRaw != null && !isBillingCurrency(currencyRaw)) {
            return NextResponse.json(
                { success: false, error: 'Invalid currency. Must be "INR" or "USD"' },
                { status: 400 }
            );
        }

        const billing = await loadBillingSoTByAccountId(userId, paying.billingAccountId);
        const requestedCurrency: BillingCurrency = parseBillingCurrency(currencyRaw, 'USD');
        const liveSub =
            !!billing.razorpaySubscriptionId &&
            (billing.planStatus === 'active' || billing.planStatus === 'authenticated');
        const currency: BillingCurrency = liveSub
            ? (billing.currency ?? 'USD')
            : requestedCurrency;
        if (liveSub && currency !== requestedCurrency) {
            return NextResponse.json(
                {
                    success: false,
                    error: 'Plan changes must stay in the same currency as the existing subscription',
                },
                { status: 400 }
            );
        }

        // A plan that is paid now: a second payment for it, or for a change on top of a waiting one, would buy nothing.
        if (isEntitled(billing) && billing.razorpaySubscriptionId) {
            const same = isSamePlan(billing.plan, billing.billingCycle, planType, billingPeriod);
            if ((same && !billing.cancelAtPeriodEnd) || billing.hasScheduledChanges) {
                return NextResponse.json(
                    {
                        success: false,
                        error: same
                            ? 'You are already on this plan'
                            : 'A plan change is already scheduled for the end of this billing cycle.',
                    },
                    { status: 400 }
                );
            }
        }

        const razorpay = new Razorpay({
            key_id: RAZORPAY_CONFIG.keyId,
            key_secret: RAZORPAY_CONFIG.keySecret,
        });

        const planDetails = getPlanDetailsByPeriod(
            planType as SelfServePlanType,
            billingPeriod as BillingPeriod,
            currency
        );
        const razorpayPlanId = getRazorpayPlanId(
            planType as SelfServePlanType,
            billingPeriod as BillingPeriod,
            currency
        );

        // The wallet moves to the new plan only when it names the one it replaces, also when that one
        // is not paid any more. Without this the customer pays and the webhook drops the new plan.
        const replaces =
            billing.razorpaySubscriptionId && !isTerminalPlanStatus(billing.planStatus)
                ? billing.razorpaySubscriptionId
                : null;

        const affiliateOfferId = process.env.RAZORPAY_AFFILIATE_OFFER_ID || '';
        const shouldApplyOffer = couponCode?.valid && couponCode.type === 'affiliate' && couponCode.discountAmount > 0 && affiliateOfferId;

        const subscription = await razorpay.subscriptions.create({
            plan_id: razorpayPlanId,
            total_count: billingPeriod === 'annual' ? 1 : 12,
            quantity: 1,
            customer_notify: 1,
            ...(shouldApplyOffer && { offer_id: affiliateOfferId }),
            notes: {
                userId,
                planType,
                billingPeriod,
                currency,
                billing_account_id: paying.billingAccountId,
                userEmail: userEmail || '',
                userName: userName || '',
                ...(replaces && {
                    replacing_subscription_id: replaces,
                    upgrade_flow: 'true',
                }),
                ...(couponCode?.valid && {
                    couponApplied: 'true',
                    couponCode: couponCode.couponCode || '',
                    couponType: couponCode.type || '',
                    discountAmount: couponCode.discountAmount?.toString() || '0',
                    affiliateId: couponCode.affiliateId || '',
                }),
            },
        });

        await upsertRazorpaySubscription(sql, subscription.id, paying.billingAccountId, {
            planType,
        });

        return NextResponse.json({
            success: true,
            subscriptionId: subscription.id,
            planId: razorpayPlanId,
            amount: planDetails.price,
            currency: planDetails.currency,
            razorpayKeyId: RAZORPAY_CONFIG.keyId,
            shortUrl: subscription.short_url,
        });

    } catch (error: any) {
        console.error('❌ Subscription creation error:', error);
        return NextResponse.json(
            {
                success: false,
                error: error.message || 'Failed to create subscription',
            },
            { status: 500 }
        );
    }
}
