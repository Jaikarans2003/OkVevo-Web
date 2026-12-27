'use client'

/** What opens at the side of a table: one person, one company or one job. */
import type { ReactNode } from 'react'

import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import type { Col } from '@/lib/admin/tables'

import { DataTable, type Row } from './DataTable'
import { Box, DayChart, Facts } from './parts'
import { Tabbed } from './Tabbed'

export type Shown = { kind: 'user' | 'company' | 'job'; row: Row; cols: Col[] }

function body({ kind, row, cols }: Shown): { title: string; about: string; more: ReactNode } {
  const facts = <Facts row={row} cols={cols} />
  if (kind === 'job') {
    return {
      title: String(row.model ?? 'Job'), about: `Job of ${String(row.user_label ?? 'an unknown user')}`,
      more: <>{facts}<Box title="Tries at the vendors"><DataTable small name="attempts" fixed={{ hold_id: row.id }} empty="No tries are recorded. Only pictures and videos have them." /></Box></>,
    }
  }
  const list = (name: string, fixed: Record<string, string>, hide: string[], empty?: string) => <DataTable key={name} small name={name} fixed={fixed} hide={hide} empty={empty} />
  if (kind === 'user') {
    const of = { user_id: row.id }
    return {
      title: String(row.name || row.email || row.id), about: String(row.companies ?? 'Individual account'),
      more: <>{facts}<DayChart who={of} /><Tabbed tabs={{
        Jobs: list('jobs', of, ['user_label'], 'No jobs yet.'),
        Payments: list('payments', of, ['user_label'], 'No payments yet.'),
        Credits: list('credits', of, ['account'], 'No credits yet.'),
      }} /></>,
    }
  }
  const of = { org_id: row.id }
  return {
    title: String(row.name), about: row.parent ? `Company of ${String(row.parent)}` : String(row.type),
    more: <>{facts}<DayChart who={of} /><Tabbed tabs={{
      People: list('people', of, [], 'Nobody is in this company.'),
      ...(row.parent ? {} : { Companies: list('organisations', { parent_id: row.id }, ['type'], 'This company has no companies under it.') }),
      Jobs: list('jobs', of, ['company'], 'No jobs yet.'),
      Payments: list('payments', of, ['company'], 'No payments yet.'),
      Credits: list('credits', of, ['company'], 'No credits yet.'),
      Changes: list('audit', of, [], 'Nothing was changed yet.'),
    }} /></>,
  }
}

export function SidePanel({ shown, close }: { shown: Shown | null; close: () => void }) {
  const b = shown ? body(shown) : null
  return (
    <Sheet open={!!b} onOpenChange={(o) => { if (!o) close() }}>
      <SheetContent className="w-full overflow-y-auto text-foreground sm:max-w-4xl">
        {b ? (
          <div key={shown!.row.id} className="grid min-w-0 gap-5">
            <SheetHeader>
              <SheetTitle>{b.title}</SheetTitle>
              <SheetDescription>{b.about}</SheetDescription>
            </SheetHeader>
            {b.more}
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}
