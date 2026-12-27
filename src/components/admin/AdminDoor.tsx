'use client'

/**
 * On the "not found" page: whoever is signed in and asked for /admin gets the cookie if the server
 * knows them as an admin, and the page opens at once. It does not wait for the cookie, so it also
 * works when the hosting drops it. Everyone else sees nothing but "not found".
 */
import dynamic from 'next/dynamic'
import { usePathname } from 'next/navigation'
import { useEffect, useState, type ReactNode } from 'react'

import { adminFetch, useSignedIn } from './client'

const AdminApp = dynamic(() => import('./AdminApp'), { ssr: false })

export default function AdminDoor({ children }: { children: ReactNode }) {
  const wanted = /^\/admin(\/|$)/.test(usePathname() ?? '')
  const { user } = useSignedIn()
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (wanted && user) adminFetch('session', {}).then(() => setOpen(true), () => {})
  }, [wanted, user])
  return open ? <AdminApp /> : children
}
