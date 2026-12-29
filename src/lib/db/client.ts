/**
 * Server-only Postgres client (Supavisor transaction pooler, port 6543).
 * Browser / desktop never import this — they talk to OkVevo HTTP APIs only.
 * Lazy: first call throws if DATABASE_URL is missing outside local.
 */
import postgres from 'postgres'

import { isLocalMode, localDefault, required } from '@/config/env'

import { assertLocalDatabaseUrl, isTestEntry } from './localOnly'

const globalForDb = globalThis as typeof globalThis & {
  __okvevoSql?: ReturnType<typeof postgres>
}

function createSql(): ReturnType<typeof postgres> {
  const local = isLocalMode()
  const url = local
    ? localDefault(
        'DATABASE_URL',
        'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
        process.env
      )
    : required('DATABASE_URL', process.env)
  if (isTestEntry()) assertLocalDatabaseUrl(url)
  return postgres(url, {
    prepare: false,
    ssl: local ? false : 'require',
    max: 5,
    idle_timeout: 20,
    // Default is 30 s. An unreachable pooler must fail the request fast; the
    // next query opens a new socket (fresh DNS lookup) and retries.
    connect_timeout: 5,
    // bigint columns here are ms-epoch timestamps, well under
    // Number.MAX_SAFE_INTEGER — parse as number, not postgres.js's default
    // string, so they round-trip like the Firestore numbers they replace.
    types: {
      bigint: {
        to: 20,
        from: [20],
        serialize: (x: number) => String(x),
        parse: (x: string) => Number(x),
      },
    },
  })
}

function getSql(): ReturnType<typeof postgres> {
  if (!globalForDb.__okvevoSql) {
    globalForDb.__okvevoSql = createSql()
  }
  return globalForDb.__okvevoSql
}

/**
 * Drop the pool: queued and in-flight queries reject, the next query opens
 * fresh sockets. For sockets that hang mid-query (postgres.js has no query
 * timeout), e.g. after a pooler backend switch.
 */
export function resetSql(): void {
  const old = globalForDb.__okvevoSql
  globalForDb.__okvevoSql = undefined
  old?.end({ timeout: 0 }).catch(() => {}) // rejects with CONNECTION_DESTROYED for hung sockets
}

/**
 * Module-scope client. postgres.js is a callable tagged template — Proxy
 * forwards calls and methods to the lazy instance.
 */
export const sql: ReturnType<typeof postgres> = new Proxy(function okvevoSql() {} as never, {
  apply(_target, _thisArg, argArray) {
    const query = Reflect.apply(getSql() as unknown as (...a: unknown[]) => unknown, getSql(), argArray)
    // One question per connection at a time. When all connections are in use, postgres.js puts the
    // next question on a busy one; Supavisor loses that answer, the request hangs until it is cut
    // off, and the connection stays blocked for every other page. "false" after sending means: this
    // connection is full. Not `max_pipeline: 0`, which breaks sql.begin. (overviewPooler.ledgercheck)
    if (query instanceof Promise) (query as unknown as { options: { onexecute?: () => boolean } }).options.onexecute = () => false
    return query
  },
  get(_target, prop, _receiver) {
    const client = getSql() as unknown as Record<PropertyKey, unknown>
    const value = client[prop]
    return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(client) : value
  },
}) as ReturnType<typeof postgres>
