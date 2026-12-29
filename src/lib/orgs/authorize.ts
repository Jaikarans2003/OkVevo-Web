/**
 * Org access: active membership first (that role's rights, including spend),
 * else platform admin (read-only, canSpend false — never removes member rights),
 * else owner of the parent super-org (inherited_read — never spending).
 */
import type { DbHandle } from '@/lib/db/wallet'
import { isPlatformAdmin } from '@/lib/api/me'

export type OrgRole = 'owner' | 'member'
export type OrgNeed = 'read' | 'spend' | 'owner'

export type OrgRow = {
  id: string
  publicId: string
  kind: 'org' | 'super_org'
  parentId: string | null
  name: string
}

const ROLE_RANK: Record<OrgRole, number> = { member: 1, owner: 2 }

function needRank(need: OrgNeed): number {
  if (need === 'read' || need === 'spend') return ROLE_RANK.member
  return ROLE_RANK.owner
}

export async function loadOrgByPublicId(
  db: DbHandle,
  publicId: string
): Promise<OrgRow | null> {
  const rows = await db`
    select id, public_id, kind, parent_id, name
    from organizations
    where public_id = ${publicId}
  `
  const row = rows[0] as Record<string, unknown> | undefined
  if (!row) return null
  return {
    id: String(row.id),
    publicId: String(row.public_id),
    kind: row.kind as 'org' | 'super_org',
    parentId: (row.parent_id as string | null) ?? null,
    name: String(row.name),
  }
}

export type AuthorizeOk = {
  ok: true
  org: OrgRow
  role: OrgRole | 'platform_admin' | 'inherited_read'
  /** Only active direct members of this org may spend its wallet. */
  canSpend: boolean
}

export type AuthorizeFail = { ok: false; code: 'org_not_found' | 'org_access_denied' }

export async function authorizeOrg(
  db: DbHandle,
  opts: {
    userId: string
    orgPublicId: string
    need: OrgNeed
    email?: string | null
    emailVerified?: boolean
  }
): Promise<AuthorizeOk | AuthorizeFail> {
  const org = await loadOrgByPublicId(db, opts.orgPublicId)
  if (!org) return { ok: false, code: 'org_not_found' }

  const membership = await db`
    select role from memberships
    where org_id = ${org.id}
      and user_id = ${opts.userId}
      and status = 'active'
  `
  const directRole = membership[0]?.role as OrgRole | undefined
  if (directRole && ROLE_RANK[directRole] >= needRank(opts.need)) {
    return { ok: true, org, role: directRole, canSpend: true }
  }

  if (
    isPlatformAdmin({
      email: opts.email,
      email_verified: opts.emailVerified === true,
    })
  ) {
    // No membership: support/view only. Never spend, never act as the owner.
    if (opts.need !== 'read') {
      return { ok: false, code: 'org_access_denied' }
    }
    return { ok: true, org, role: 'platform_admin', canSpend: false }
  }

  // Inherited read from parent super-org — never spend, never owner mutations.
  if (org.parentId && opts.need === 'read') {
    const parent = await db`
      select m.role
      from memberships m
      join organizations o on o.id = m.org_id
      where m.org_id = ${org.parentId}
        and m.user_id = ${opts.userId}
        and m.status = 'active'
        and o.kind = 'super_org'
        and m.role = 'owner'
    `
    if (parent[0]) {
      return { ok: true, org, role: 'inherited_read', canSpend: false }
    }
  }

  return { ok: false, code: 'org_access_denied' }
}
