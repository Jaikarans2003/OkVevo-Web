/**
 * Price sync history writes + its own lease row (Decision 19).
 * Run: npx tsx src/lib/media/priceSync.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'

const { sql } = await import('@/lib/db/client')
const { PRICE_SYNC_LEASE_ID, recordCost } = await import('./priceSync')
const { claimMediaSyncLease, releaseMediaSyncLease, MEDIA_SYNC_LEASE_ID } = await import('./syncLease')

const path = `ledger/price-sync-${Date.now().toString(16)}`
const tier = 'resolution=720p'

assert.equal(await recordCost('fal', path, tier, { costUsd: 0.1, listUsd: 0.1, percentDiscount: 0 }), 'new')
assert.equal(await recordCost('fal', path, tier, { costUsd: 0.1, listUsd: 0.1, percentDiscount: 0 }), 'unchanged')
assert.equal(await recordCost('fal', path, tier, { costUsd: 0.05, listUsd: 0.1, percentDiscount: 50 }), 'changed')

const rows = await sql<{ cost_usd: string; vendor_sale: boolean; open: boolean }[]>`
  select cost_usd, vendor_sale, valid_to is null as open
    from public.media_vendor_cost_history
   where vendor = 'fal' and model_path = ${path} and tier_key = ${tier}
   order by valid_from
`
assert.equal(rows.length, 2, 'append-only: one row per observed change')
assert.deepEqual(
  rows.map((r) => [Number(r.cost_usd), r.vendor_sale, r.open]),
  [
    [0.1, false, false],
    [0.05, true, true],
  ],
  'trigger closes the previous api row'
)

// Price lease is independent of the catalog lease.
const price = await claimMediaSyncLease(60_000, sql, PRICE_SYNC_LEASE_ID)
assert.ok(price, 'price lease row exists and is claimable')
assert.equal(await claimMediaSyncLease(60_000, sql, PRICE_SYNC_LEASE_ID), null, 'second price run is a no-op')
const catalog = await claimMediaSyncLease(60_000, sql, MEDIA_SYNC_LEASE_ID)
assert.ok(catalog, 'catalog sync is not blocked by price sync')
await releaseMediaSyncLease(sql, PRICE_SYNC_LEASE_ID)
await releaseMediaSyncLease(sql, MEDIA_SYNC_LEASE_ID)

console.log('priceSync.ledgercheck: ok')
await sql.end({ timeout: 1 })
