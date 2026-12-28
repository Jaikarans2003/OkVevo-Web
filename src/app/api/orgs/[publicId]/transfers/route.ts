import { NextRequest, NextResponse } from 'next/server'

import { withTx } from '@/lib/db/tx'
import { auth } from '@/lib/firebase-admin'
import { gatewayIdToken } from '@/lib/gateway/auth'
import { decodeCursor } from '@/lib/analytics/cursor'
import { authorizeOrg, loadOrgByPublicId } from '@/lib/orgs/authorize'
import { listSuperOrgTransfers, listTransferReceipts } from '@/lib/orgs/orgDashboard'
import { parseLimit } from '@/lib/orgs/orgLists'
import { transferCredits } from '@/lib/orgs/transferCredits'
import { getBillingByOrgId } from '@/lib/db/wallet'
import { sql } from '@/lib/db/client'
import { isAuthed, requireAuthed } from '@/lib/orgs/orgHttp'

export const runtime = 'nodejs'

type Ctx = { params: Promise<{ publicId: string }> }

/**
 * GET /api/orgs/:publicId/transfers — owner, or a site admin (read only). Keyset-paged (`cursor`, `limit` <= 50).
 * Super-org: outbound sends with repaid/added split; `to=<childPublicId>` filters one child.
 * Child org: received receipts with repaid/added split.
 */
export async function GET(req: NextRequest, ctx: Ctx) {
  const user = await requireAuthed(req)
  if (!isAuthed(user)) return user

  const { publicId } = await ctx.params
  const url = new URL(req.url)
  const limit = parseLimit(url.searchParams.get('limit'))
  if (limit == null) {
    return NextResponse.json({ error: 'invalid_limit', code: 'invalid_limit' }, { status: 400 })
  }
  const cursorRaw = url.searchParams.get('cursor')
  const cursor = decodeCursor(cursorRaw)
  if (cursorRaw && !cursor) {
    return NextResponse.json({ error: 'invalid_cursor', code: 'invalid_cursor' }, { status: 400 })
  }

  const authz = await authorizeOrg(sql, {
    userId: user.uid,
    orgPublicId: publicId,
    need: 'read',
    email: user.email,
    emailVerified: user.emailVerified,
  })
  if (!authz.ok) {
    return NextResponse.json(
      { error: authz.code, code: authz.code },
      { status: authz.code === 'org_not_found' ? 404 : 403 }
    )
  }
  if (authz.role !== 'owner' && authz.role !== 'platform_admin') {
    return NextResponse.json({ error: 'org_access_denied', code: 'org_access_denied' }, { status: 403 })
  }

  const billing = await getBillingByOrgId(sql, authz.org.id)
  if (!billing) {
    return NextResponse.json({ items: [], nextCursor: null })
  }

  if (authz.org.kind === 'super_org') {
    const to = (url.searchParams.get('to') ?? '').trim() || null
    const page = await listSuperOrgTransfers(sql, {
      superOrgId: authz.org.id,
      superBillingAccountId: billing.id,
      limit,
      cursor: cursorRaw,
      to,
    })
    return NextResponse.json(page)
  }

  let superOrgName = 'your super-organisation'
  if (authz.org.parentId) {
    const parent = await sql`select name from organizations where id = ${authz.org.parentId}`
    if (parent[0]) superOrgName = String(parent[0].name)
  }
  const page = await listTransferReceipts(sql, {
    childBillingAccountId: billing.id,
    superOrgName,
    limit,
    cursor: cursorRaw,
  })
  return NextResponse.json(page)
}

/** POST /api/orgs/:publicId/transfers — super-org owner sends top-up credits to a child. */
export async function POST(req: NextRequest, ctx: Ctx) {
  const token = gatewayIdToken(req)
  if (!token) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  let decoded: { uid: string; email?: string; email_verified?: boolean }
  try {
    decoded = await auth.verifyIdToken(token)
  } catch {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  const { publicId } = await ctx.params
  let body: { toOrg?: unknown; credits?: unknown; idempotencyKey?: unknown }
  try {
    body = (await req.json()) as typeof body
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 })
  }

  const toOrgPublicId = typeof body.toOrg === 'string' ? body.toOrg : ''
  const credits = typeof body.credits === 'number' ? body.credits : Number(body.credits)
  const idempotencyKey =
    typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : ''

  if (!toOrgPublicId || !idempotencyKey || !Number.isInteger(credits) || credits <= 0) {
    return NextResponse.json({ error: 'invalid_body' }, { status: 400 })
  }

  const authz = await authorizeOrg(sql, {
    userId: decoded.uid,
    orgPublicId: publicId,
    need: 'owner',
    email: decoded.email,
    emailVerified: decoded.email_verified === true,
  })
  if (!authz.ok) {
    return NextResponse.json(
      { error: authz.code, code: authz.code },
      { status: authz.code === 'org_not_found' ? 404 : 403 }
    )
  }
  if (authz.org.kind !== 'super_org') {
    return NextResponse.json({ error: 'not_super_org', code: 'not_super_org' }, { status: 400 })
  }

  const child = await loadOrgByPublicId(sql, toOrgPublicId)
  if (!child) {
    return NextResponse.json({ error: 'org_not_found', code: 'org_not_found' }, { status: 404 })
  }

  const result = await withTx((tx) =>
    transferCredits(tx, {
      fromSuperOrgId: authz.org.id,
      toOrgId: child.id,
      credits,
      idempotencyKey,
      actorUserId: decoded.uid,
    })
  )

  if (!result.ok) {
    const status =
      result.code === 'insufficient_quota'
        ? 402
        : result.code === 'idempotency_conflict'
          ? 409
          : result.code === 'plan_not_active'
            ? 403
            : result.code === 'not_child' || result.code === 'not_found'
              ? 403
              : 400
    return NextResponse.json({ error: result.code, code: result.code }, { status })
  }

  return NextResponse.json({
    success: true,
    transferred: result.transferred,
    debtRecovered: result.debtRecovered,
    fromBalance: result.fromBalance,
    toBalance: result.toBalance,
    idempotent: result.idempotent,
  })
}
