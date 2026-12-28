'use client'

/** /admin: a sidebar and nine pages. It moves between them in the browser, without asking the server for a page. */
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query'
import { Bell, Building2, Clapperboard, Coins, CreditCard, LayoutDashboard, Mail, Sparkles, User, Users, type LucideIcon } from 'lucide-react'
import { usePathname } from 'next/navigation'
import { useEffect, useState, type MouseEvent, type ReactNode } from 'react'

import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarRail, SidebarTrigger,
} from '@/components/ui/sidebar'

import { adminJson, TooSlow, useSignedIn } from './client'
import { DataTable, type Row } from './DataTable'
import Models from './Models'
import Overview from './Overview'
import { Confirm } from './parts'
import { SidePanel, type Shown } from './SidePanel'
import { Tabbed } from './Tabbed'

type Show = (kind: Shown['kind']) => (row: Row, cols: Shown['cols']) => void
type Page = { slug: string; name: string; icon: LucideIcon; body: (show: Show) => ReactNode }

const APPROVE_ERRORS: Record<string, string> = {
  already_approved: 'This application was approved already.', not_found: 'This application was not found.', negative_balance: 'This account owes credits. It must be paid back first.',
  has_active_members: 'This company still has other people in it. They must leave first.',
}

function Approve({ row }: { row: Row }) {
  const cache = useQueryClient()
  if (row.state !== 'waiting') return null
  const name = String(row.requested_name ?? 'this company')
  return (
    <Confirm
      label="Approve" title={`Approve ${name}?`}
      text={`The account of ${String(row.email)} becomes the parent company “${name}”. Its credits move to the company, and its own subscription ends after the paid period. This cannot be undone here.`}
      run={() => adminJson(`super-org-applications/${row.id}/approve`, {}).then(
        () => cache.invalidateQueries({ queryKey: ['admin'] }),
        (e: Error) => { throw new Error(APPROVE_ERRORS[e.message] ?? e.message) }
      )}
    />
  )
}

const PAGES: Page[] = [
  { slug: '', name: 'Overview', icon: LayoutDashboard, body: () => <Overview /> },
  { slug: 'users', name: 'Users', icon: Users, body: (show) => <DataTable name="users" onRow={show('user')} empty="Nobody has signed up yet." /> },
  {
    slug: 'organisations', name: 'Organisations', icon: Building2, body: (show) => (
      <Tabbed tabs={{
        Companies: <DataTable name="organisations" onRow={show('company')} expand={(row) => <DataTable small name="people" fixed={{ org_id: row.id }} empty="Nobody is in this company." />} empty="There are no companies yet." />,
        Individuals: <DataTable name="users" fixed={{ account_type: 'Individual' }} hide={['account_type', 'companies', 'wallet']} onRow={show('user')} empty="There are no individual accounts yet." />,
      }} />
    ),
  },
  { slug: 'models', name: 'AI models', icon: Sparkles, body: () => <Models /> },
  { slug: 'jobs', name: 'Jobs', icon: Clapperboard, body: (show) => <DataTable name="jobs" onRow={show('job')} empty="No jobs yet." /> },
  {
    slug: 'payments', name: 'Payments', icon: CreditCard, body: () => (
      <Tabbed tabs={{
        Payments: <DataTable name="payments" empty="No payments yet." />,
        Subscriptions: <DataTable name="subscriptions" empty="No subscriptions yet." />,
        Refunds: <DataTable name="payments" fixed={{ has_refund: 'true' }} empty="Nothing was refunded yet." />,
      }} />
    ),
  },
  { slug: 'credits', name: 'Credits', icon: Coins, body: () => <DataTable name="credits" empty="No credits were given or used yet." /> },
  { slug: 'messages', name: 'Messages', icon: Mail, body: () => <DataTable name="messages" action={(row) => <Approve row={row} />} empty="No messages yet." /> },
  { slug: 'alerts', name: 'Alerts', icon: Bell, body: () => <DataTable name="alerts" empty="No alerts. All is well." /> },
]

function Shell() {
  const slug = (usePathname() ?? '').split('/')[2] ?? ''
  const page = PAGES.find((p) => p.slug === slug) ?? PAGES[0]!
  const { user, ready } = useSignedIn()
  const [shown, setShown] = useState<Shown | null>(null)
  useEffect(() => { document.title = `${page.name} · OkVevo admin` }, [page])
  const go = (e: MouseEvent, href: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) return
    e.preventDefault()
    window.history.pushState(null, '', href)
  }
  const signedOut = process.env.NODE_ENV !== 'development' && ready && !user
  return (
    <SidebarProvider className="min-h-svh w-full text-foreground">
      <Sidebar collapsible="icon">
        <SidebarHeader className="flex h-14 flex-row items-center gap-2 border-b px-3">
          <img src="/OKVEVO%20Logos%20WithOut%20BackGrounds/Orange.svg" alt="OkVevo" width={28} height={28} />
          <span className="font-medium group-data-[collapsible=icon]:hidden">Admin</span>
        </SidebarHeader>
        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupContent>
              <SidebarMenu>
                {PAGES.map((p) => {
                  const href = p.slug ? `/admin/${p.slug}` : '/admin'
                  return (
                    <SidebarMenuItem key={p.slug}>
                      <SidebarMenuButton asChild isActive={p === page} tooltip={p.name} className="data-[active=true]:bg-primary data-[active=true]:font-medium data-[active=true]:text-primary-foreground">
                        <a href={href} aria-current={p === page ? 'page' : undefined} onClick={(e) => go(e, href)}><p.icon aria-hidden /><span>{p.name}</span></a>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  )
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>
        <SidebarFooter className="border-t">
          <SidebarMenuButton asChild tooltip="Back to the website">
            <a href="/dashboard"><User aria-hidden /><span className="truncate">{user?.email ?? (process.env.NODE_ENV === 'development' ? 'Local build' : 'Not signed in')}</span></a>
          </SidebarMenuButton>
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>
      <SidebarInset className="min-w-0 bg-background">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b bg-card px-5">
          <SidebarTrigger aria-label="Open or close the menu" />
          <h1 className="text-lg font-semibold">{page.name}</h1>
          <span className="ml-auto text-xs text-muted-foreground">All times are Indian time</span>
        </header>
        <div className="min-w-0 p-5" key={page.slug}>
          {signedOut ? <p>You are signed out. <a href="/login" className="underline underline-offset-4">Sign in</a>, then open this page again.</p>
            : page.body((kind) => (row, cols) => setShown({ kind, row, cols }))}
        </div>
      </SidebarInset>
      <SidePanel shown={shown} close={() => setShown(null)} />
    </SidebarProvider>
  )
}

export default function AdminApp() {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: (n, e) => n < 1 && !(e instanceof TooSlow) } } }))
  return <QueryClientProvider client={client}><Shell /></QueryClientProvider>
}
