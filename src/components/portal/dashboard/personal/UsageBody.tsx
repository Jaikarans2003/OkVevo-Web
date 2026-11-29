'use client'

/**
 * Personal Usage module: tabs Usage (ledger) and Jobs (the jobs log).
 */
import { useState } from 'react'

import ModulePage from '@/components/portal/ModulePage'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { queryKeys } from '@/hooks/useAuthedQuery'
import { useAccount } from '@/lib/orgs/accountContext'

import UsageLedger from '../UsageLedger'
import JobsTable, { useJobsExplore } from './JobsTable'
import { useTransactionsQuery } from './queries'

export default function PersonalUsage() {
  const account = useAccount()
  const base = queryKeys.usage(account)
  const ledger = useTransactionsQuery([...base, 'ledger'])
  const jobs = useJobsExplore([...base, 'jobs'])
  const [tab, setTab] = useState<'usage' | 'jobs'>('usage')

  return (
    <ModulePage
      title="Usage"
      placeholder="Usage module lands in the next wave."
      queryKey={base}
      query={tab === 'usage' ? ledger : jobs.query}
    >
      <Tabs value={tab} onValueChange={(v) => setTab(v as 'usage' | 'jobs')}>
        <TabsList>
          <TabsTrigger value="usage">Usage</TabsTrigger>
          <TabsTrigger value="jobs">Jobs</TabsTrigger>
        </TabsList>
        <TabsContent value="usage" className="pt-6">
          <UsageLedger query={ledger} variant="personal" title="Usage" />
        </TabsContent>
        <TabsContent value="jobs" className="pt-6">
          <JobsTable state={jobs} />
        </TabsContent>
      </Tabs>
    </ModulePage>
  )
}