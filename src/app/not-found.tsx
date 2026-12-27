import type { Metadata } from 'next'
import Link from 'next/link'

import AdminDoor from '@/components/admin/AdminDoor'

export const metadata: Metadata = { title: 'Page not found', robots: { index: false, follow: false } }

export default function NotFound() {
  return (
    <AdminDoor>
      <main className="grid min-h-dvh place-content-center gap-3 bg-background p-6 text-center text-foreground">
        <p className="text-sm text-muted-foreground">404</p>
        <h1 className="text-2xl font-semibold">Page not found</h1>
        <p className="text-muted-foreground">There is no page at this address.</p>
        <Link href="/" className="mt-2 underline underline-offset-4">Go to the home page</Link>
      </main>
    </AdminDoor>
  )
}
