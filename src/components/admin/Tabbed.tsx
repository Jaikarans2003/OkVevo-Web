'use client'

import type { ReactNode } from 'react'

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

export function Tabbed({ tabs }: { tabs: Record<string, ReactNode> }) {
  const names = Object.keys(tabs)
  return (
    <Tabs defaultValue={names[0]} className="min-w-0">
      <TabsList>{names.map((n) => <TabsTrigger key={n} value={n}>{n}</TabsTrigger>)}</TabsList>
      {names.map((n) => <TabsContent key={n} value={n} className="mt-3">{tabs[n]}</TabsContent>)}
    </Tabs>
  )
}
