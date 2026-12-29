/** Does the user confirm this price first? Decided here, so it can change without an app update. */
import { sql } from '@/lib/db/client'
import { getBillingById, getBillingByOrgId } from '@/lib/db/wallet'
import { resolvePayingWallet } from '@/lib/orgs/orgContext'

/** Part of the plan's monthly credits one job may use without asking. */
const ASK_ABOVE = 0.1

/** Monthly credits of the plan behind the paying wallet; a company wallet without its own plan uses its parent's. 0 = no plan known. */
async function monthlyCredits(o: { uid: string; orgPublicId?: string | null; endCustomerRef?: string | null }): Promise<number> {
  const paying = await resolvePayingWallet(sql, { userId: o.uid, orgPublicId: o.orgPublicId, endCustomerRef: o.endCustomerRef })
  const billing = paying.ok ? await getBillingById(sql, paying.billingAccountId) : null
  if (!billing) return 0
  if (billing.creditsIncluded > 0 || !billing.ownerOrgId) return billing.creditsIncluded
  const [org] = await sql<{ parent_id: string | null }[]>`select parent_id from public.organizations where id = ${billing.ownerOrgId}`
  return (org?.parent_id ? (await getBillingByOrgId(sql, org.parent_id))?.creditsIncluded : 0) ?? 0
}

/** `always`: the model is asked for in every mode (a trained character). */
export async function needsOk(o: { uid: string; orgPublicId?: string | null; endCustomerRef?: string | null; credits: number; always?: boolean }): Promise<boolean> {
  return o.always === true || o.credits > (await monthlyCredits(o)) * ASK_ABOVE
}
