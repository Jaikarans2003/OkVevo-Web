import type { Metadata } from 'next'
import { cookies } from 'next/headers'
import { notFound } from 'next/navigation'

import AdminApp from '@/components/admin/AdminApp'
import { ADMIN_COOKIE, adminCookie } from '@/lib/admin/requireAdmin'

export const metadata: Metadata = { title: 'Admin', robots: { index: false, follow: false } }

/** An empty shell: all data comes from /api/admin, which checks the sign-in itself. */
export default async function AdminPage() {
  if (!(await adminCookie((await cookies()).get(ADMIN_COOKIE)?.value))) notFound()
  return <AdminApp />
}
