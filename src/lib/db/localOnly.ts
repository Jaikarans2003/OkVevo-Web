/**
 * Tests (ledger/self checks, emulators) may only touch the local Supabase.
 * A stray staging/production DATABASE_URL in the shell must fail the run,
 * never write fixtures. Mirrored in scripts/test-ledger.mjs + check-all.mjs.
 */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function isLocalDatabaseUrl(url: string | undefined): boolean {
  if (!url) return true
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname)
  } catch {
    return false
  }
}

export function isTestEntry(argv1 = process.argv[1] ?? ''): boolean {
  return /\.(ledgercheck|selfcheck|emulator)\.ts$/.test(argv1)
}

export function assertLocalDatabaseUrl(url: string | undefined): void {
  if (!isLocalDatabaseUrl(url)) {
    throw new Error(
      'Refusing to run tests: DATABASE_URL points at a non-local database. ' +
        'Tests run only against local Supabase (127.0.0.1). Unset DATABASE_URL and retry.'
    )
  }
}
