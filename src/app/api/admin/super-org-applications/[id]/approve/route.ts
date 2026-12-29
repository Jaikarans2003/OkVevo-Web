import { NextRequest, NextResponse } from 'next/server'

import { requireAdmin } from '@/lib/admin/requireAdmin'
import { ensureMe } from '@/lib/api/me'
import { cancelSubscriptionAtPeriodEndAfterCommit } from '@/lib/billing/cancelSubscriptionAtPeriodEnd'
import { sql } from '@/lib/db/client'
import { getBillingByOrgId } from '@/lib/db/wallet'
import { withTx } from '@/lib/db/tx'
import { approveSuperOrgApplication } from '@/lib/orgs/approveSuperOrg'

export const runtime = 'nodejs'

type Ctx = { params: Promise<{ id: string }> }

/** POST /api/admin/super-org-applications/:id/approve — platform admin only. */
export async function POST(req: NextRequest, ctx: Ctx) {
  const admin = await requireAdmin(req, { write: true })
  if (admin instanceof Response) return admin

  await ensureMe(admin.uid, { email: admin.email, displayName: admin.name })

  const { id } = await ctx.params
  const result = await withTx((tx) =>
    approveSuperOrgApplication(tx, { applicationId: id, approvedBy: admin.uid })
  )

  if (!result.ok) {
    const status =
      result.code === 'already_approved' ||
      result.code === 'negative_balance' ||
      result.code === 'has_active_members'
        ? 409
        : result.code === 'not_found'
          ? 404
          : 400
    return NextResponse.json({ error: result.code, code: result.code }, { status })
  }

  // Same wallet converted in place — cancel its Razorpay sub after commit.
  const orgWallet = await getBillingByOrgId(sql, result.orgId)
  if (orgWallet?.razorpaySubscriptionId) {
    await cancelSubscriptionAtPeriodEndAfterCommit({
      billingAccountId: orgWallet.id,
      razorpaySubscriptionId: orgWallet.razorpaySubscriptionId,
      reason: 'approve.super_org',
    })
  }

  return NextResponse.json({
    success: true,
    orgPublicId: result.orgPublicId,
    orgId: result.orgId,
    created: result.created,
    joinCode: result.joinCode,
  })
}
