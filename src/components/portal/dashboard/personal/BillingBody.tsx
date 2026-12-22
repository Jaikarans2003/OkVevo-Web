'use client'

/**
 * Personal Billing module (catch-all slug): tabs Usage | Credits | Payments,
 * deep-linked at /dashboard/personal/billing/{tab}. The /dashboard/billing/*
 * redirect lands here with slug + query preserved; legacy plan-action slugs
 * (change-plan, cancel, upgrade) open the plan modal in AccountBillingActions;
 * unknown slugs stay on the default tab. /billing/transactions redirects to Usage.
 */
import { useEffect } from 'react'
import { useParams, useRouter } from 'next/navigation'

import AccountBillingActions from '@/components/billing/AccountBillingActions'
import ModulePage from '@/components/portal/ModulePage'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { accountKey, useAccount } from '@/lib/orgs/accountContext'

import CreditsPanel from './CreditsPanel'
import PaymentsTable from './PaymentsTable'
import UsageExplore, { useUsageExplore } from './UsageExplore'
import { useCreditsQuery, usePaymentsQuery } from './queries'

const TABS = [
  { value: 'usage', label: 'Usage' },
  { value: 'credits', label: 'Credits' },
  { value: 'payments', label: 'Payments' },
] as const

type BillingTab = (typeof TABS)[number]['value']
const DEFAULT_TAB: BillingTab = 'usage'

function tabFromSlug(slug: string[] | undefined): BillingTab {
  const raw = slug?.[0]?.toLowerCase()
  return (TABS as readonly { value: string }[]).some((t) => t.value === raw)
    ? (raw as BillingTab)
    : DEFAULT_TAB
}

export default function PersonalBilling() {
  const account = useAccount()
  const router = useRouter()
  const params = useParams<{ slug?: string[] }>()
  const tab = tabFromSlug(params.slug)

  useEffect(() => {
    if (params.slug?.[0]?.toLowerCase() === 'transactions') {
      router.replace(`/dashboard/personal/usage${window.location.search}`)
    }
  }, [params.slug, router])

  const base = ['billing', accountKey(account)] as const
  const explore = useUsageExplore([...base, 'usage'], { enabled: tab === 'usage' })
  const credits = useCreditsQuery([...base, 'credits'], { enabled: tab === 'credits' })
  const payments = usePaymentsQuery([...base, 'payments'], { enabled: tab === 'payments' })

  const active =
    tab === 'usage' ? explore.query : tab === 'credits' ? credits : payments

  return (
    <ModulePage
      title="Billing"
      placeholder=""
      queryKey={base}
      // Plan actions stay on screen while a tab query is still loading.
      query={{ isPending: false, dataUpdatedAt: active.dataUpdatedAt }}
    >
      <AccountBillingActions />
      <Tabs
        value={tab}
        onValueChange={(v) => router.push(`/dashboard/personal/billing/${v}`)}
      >
        <TabsList>
          {TABS.map((t) => (
            <TabsTrigger key={t.value} value={t.value}>
              {t.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="usage" className="pt-6">
          <UsageExplore state={explore} />
        </TabsContent>
        <TabsContent value="credits" className="pt-6">
          <CreditsPanel query={credits} />
        </TabsContent>
        <TabsContent value="payments" className="pt-6">
          <PaymentsTable query={payments} />
        </TabsContent>
      </Tabs>
    </ModulePage>
  )
}