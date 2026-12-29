'use client'

/** Reading and writing for /admin: the sign-in token goes in a header that other websites cannot send. */
import { onAuthStateChanged, type User } from 'firebase/auth'
import { useEffect, useState } from 'react'

import { auth } from '@/config/firebase'

export function useSignedIn(): { user: User | null; ready: boolean } {
  const [state, set] = useState<{ user: User | null; ready: boolean }>({ user: null, ready: false })
  useEffect(() => onAuthStateChanged(auth, (user) => set({ user, ready: true })), [])
  return state
}

/** The development build may name a pretend admin, so price edits can be tried on a local database. */
async function signInToken(): Promise<string | undefined> {
  if (process.env.NODE_ENV === 'development' && process.env.NEXT_PUBLIC_LOCAL_ADMIN_TOKEN) return process.env.NEXT_PUBLIC_LOCAL_ADMIN_TOKEN
  await auth.authStateReady()
  return auth.currentUser?.getIdToken()
}

async function send(path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const token = await signInToken()
  const res = await fetch(`/api/admin/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal,
  })
  if (res.ok) return res
  const said = (await res.json().catch(() => null)) as { error?: string } | null
  if (said?.error) throw new Error(said.error)
  throw new Error(res.status === 404 && !(token && body === undefined) ? 'Sign in with an admin account to do this.' : `This did not work (${res.status}). Try again.`)
}
export const adminFetch = (path: string, body?: unknown) => send(path, body)

export class TooSlow extends Error {}
/** A page that is not there by then shows an error, not grey boxes for ever. */
export const limits = { loadMs: 20_000 }

/** Reading (no body) has the time limit; a change or a check that was asked for may take longer. */
export async function adminJson<T>(path: string, body?: unknown): Promise<T> {
  if (body !== undefined) return (await send(path, body)).json() as Promise<T>
  const stop = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => { no(new TooSlow('This took too long.')); stop.abort() }, limits.loadMs)
  })
  const load = send(path, undefined, stop.signal).then((r) => r.json() as Promise<T>)
  return Promise.race([load, late]).finally(() => clearTimeout(timer))
}

export async function downloadCsv(name: string, q: URLSearchParams): Promise<void> {
  const all = new URLSearchParams(q)
  all.set('csv', '1')
  all.delete('page')
  const url = URL.createObjectURL(await (await adminFetch(`lists/${name}?${all}`)).blob())
  const a = Object.assign(document.createElement('a'), { href: url, download: `okvevo-${name}.csv` })
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
