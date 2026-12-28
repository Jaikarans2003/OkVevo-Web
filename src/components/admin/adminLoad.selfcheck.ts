/**
 * An admin page that fails or takes too long says so and offers "Try again". It never shows grey boxes for ever.
 * Run: npx tsx src/components/admin/adminLoad.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import * as React from 'react'
import { renderToString } from 'react-dom/server'

Object.assign(process.env, { NODE_ENV: 'development', OKVEVO_ENV: 'local', NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'x', NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'x', NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: 'x', NEXT_PUBLIC_LOCAL_ADMIN_TOKEN: 'local', NEXT_PUBLIC_FIREBASE_API_KEY: 'x', NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'x', NEXT_PUBLIC_FIREBASE_APP_ID: 'x' })
Object.assign(globalThis, { React })
const client = await import('./client')
const { adminJson } = client
const limits = (client as { limits?: { loadMs: number } }).limits ?? { loadMs: 0 }
assert.ok(limits.loadMs >= 10_000 && limits.loadMs <= 30_000, 'a page load has a time limit')
limits.loadMs = 100

// --- The time limit ---
const answers = (f: (signal?: AbortSignal | null) => Promise<Response>) => { globalThis.fetch = ((_: string, o: RequestInit) => f(o.signal)) as typeof fetch }
const within = <T,>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, no) => { setTimeout(() => no(new Error('still waiting')), 2000).unref() })])
let stopped = false
answers((signal) => new Promise((_, no) => signal?.addEventListener('abort', () => { stopped = true; no(new Error('aborted')) })))
await assert.rejects(within(adminJson('overview')), /took too long/)
assert.ok(stopped, 'the request itself is stopped too')
answers(async () => new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"a":')) })))
await assert.rejects(within(adminJson('overview')), /took too long/, 'an answer that stops half way')
answers(async () => new Response('upstream request timeout', { status: 504 }))
await assert.rejects(within(adminJson('overview')), /did not work \(504\)/)
answers(async () => Response.json({ fine: 1 }))
assert.deepEqual(await adminJson('overview'), { fine: 1 })
answers(() => new Promise((ok) => setTimeout(() => ok(Response.json({ checked: 1 })), 300)))
assert.deepEqual(await adminJson('cost-check', {}), { checked: 1 }, 'work that was asked for, like checking all vendor costs, may take longer')

// --- What each page shows ---
const { default: Overview } = await import('./Overview')
const { default: Models } = await import('./Models')
const { DataTable } = await import('./DataTable')
const { DayChart } = await import('./parts')
const pages: [string, unknown[], React.ReactElement][] = [
  ['Overview', ['admin', 'overview'], React.createElement(Overview)],
  ['AI models', ['admin', 'models'], React.createElement(Models)],
  ['every list', ['admin', 'users', 'page=1'], React.createElement(DataTable, { name: 'users', empty: '' })],
  ['the graph', ['admin', 'usage', 'days=30'], React.createElement(DayChart)],
]
for (const [name, queryKey, page] of pages) {
  const cache = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } })
  await cache.prefetchQuery({ queryKey, retry: false, queryFn: () => Promise.reject(new Error('This took too long.')) })
  const html = renderToString(React.createElement(QueryClientProvider, { client: cache }, page))
  assert.match(html, /role="alert"/, `${name}: a clear error`)
  assert.match(html, /This took too long\./, `${name}: says what happened`)
  assert.match(html, /<button[^>]*>Try again<\/button>/, `${name}: a Try again button`)
}
console.log('adminLoad.selfcheck: ok')
process.exit(0)
