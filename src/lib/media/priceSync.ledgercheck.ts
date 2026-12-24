/**
 * Price sync history writes + its own lease row (Decision 19).
 * Run: npx tsx src/lib/media/priceSync.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'
process.env.HF_API_KEY_ID ??= 'ledger-id'
process.env.HF_API_KEY_SECRET ??= 'ledger-secret'

const { sql } = await import('@/lib/db/client')
const { PRICE_SYNC_LEASE_ID, priceRoutes, recordCost } = await import('./priceSync')
const { listedPricing } = await import('./catalogSync')
const { listMediaModels } = await import('./catalogApi')
const { vendors } = await import('./vendors')
const { quoteMediaModel } = await import('./quote')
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

// --- Sale label: cost history is for the exact request the list price is for (its defaults and default length). ---
{
  const realFetch = globalThis.fetch
  const realNow = Date.now
  globalThis.fetch = (async () => {
    throw new Error('no network in ledgercheck')
  }) as typeof fetch
  let clock = 0
  Date.now = () => realNow() + clock // the live estimate cache lasts 5 min
  const cost: Record<string, number> = {}
  for (const v of ['fal', 'higgsfield'] as const) {
    vendors[v].estimateCost = async (items) =>
      items.map((i) => (cost[i.model] == null ? null : { costUsd: cost[i.model]!, listUsd: cost[i.model]!, percentDiscount: 0 }))
  }
  const stamp = Date.now().toString(16)
  const resolution = { type: 'string', enum: ['720p', '1080p'], default: '720p' }
  const schemas = {
    fal: { json_schema: { properties: { prompt: { type: 'string' }, duration: { type: 'string', enum: ['5', '8', '10'], default: '8' }, resolution } } },
    higgsfield: { json_schema: { properties: { prompt: { type: 'string' }, duration: { type: 'integer', minimum: 1, maximum: 15, default: 8 }, resolution } } },
  }
  for (const vendor of ['fal', 'higgsfield'] as const) {
    const id = `ledger-sale-${vendor}-${stamp}`
    const salePath = `ledger/sale-${vendor}-${stamp}`
    const schema = schemas[vendor]
    await sql`insert into public.media_models (id, display_name, type, kind, status) values (${id}, ${id}, 'video', 'model', 'active')`
    await sql`
      insert into public.media_model_routes (model_id, vendor, vendor_model_id, available, vendor_input_schema)
      values (${id}, ${vendor}, ${salePath}, true, ${sql.json(schema)})
    `
    const step = async (usd: number) => {
      clock += 6 * 60_000
      cost[salePath] = usd
      await priceRoutes([{ vendor, vendor_model_id: salePath, type: 'video', vendor_input_schema: schema }], {
        falItems: 0, falPriced: 0, hfPriced: 0, changed: 0, added: 0,
      })
      const pricing = await listedPricing(vendor, salePath, 'video', schema)
      assert.ok(pricing, `${vendor}: listed`)
      await sql`update public.media_model_routes set pricing = ${sql.json(pricing as never)} where vendor = ${vendor} and vendor_model_id = ${salePath}`
      const { models } = await listMediaModels({ q: id })
      const m = models.find((x) => x.id === id)
      assert.ok(m, `${vendor}: in the catalog`)
      return { m, pricing }
    }
    const full = await step(1)
    assert.equal(Number(full.pricing.settings.duration), 8, `${vendor}: default length is 8 s`)
    assert.equal(full.m.sale, null, `${vendor}: no label at the normal price`)
    const half = await step(0.5)
    assert.ok(half.m.credits < full.m.credits, `${vendor}: lower price after a 50% cost drop`)
    assert.deepEqual(
      half.m.sale && [half.m.sale.was_price_credits, half.m.sale.now_price_credits],
      [full.m.credits, half.m.credits],
      `${vendor}: label was = earlier list price, now = list price shown`
    )
    const back = await step(1)
    assert.equal(back.m.credits, full.m.credits, `${vendor}: normal price again`)
    assert.equal(back.m.sale, null, `${vendor}: no label once the cost is back up`)
    clock += 6 * 60_000
    cost[salePath] = 0.4 // a new 30-day low
    await priceRoutes([{ vendor, vendor_model_id: salePath, type: 'video', vendor_input_schema: schema }], {
      falItems: 0, falPriced: 0, hfPriced: 0, changed: 0, added: 0,
    })
    const stale = (await listMediaModels({ q: id })).models.find((x) => x.id === id)!
    assert.equal(stale.credits, full.m.credits, `${vendor}: list waits for the hourly catalog sync`)
    assert.ok(!stale.sale || stale.sale.now_price_credits === stale.credits, `${vendor}: label now = list price shown`)
    const keys = await sql<{ tier_key: string }[]>`
      select distinct tier_key from public.media_vendor_cost_history where vendor = ${vendor} and model_path = ${salePath}
    `
    assert.deepEqual(keys.map((k) => k.tier_key), [full.pricing.tier_key], `${vendor}: history keyed like the list price`)
  }

  // Rows from before the switch priced a 5 s reference under the same key: never a sale against them.
  {
    const id = `ledger-sale-cutover-${stamp}`
    const salePath = `ledger/sale-cutover-${stamp}`
    const schema = { json_schema: { properties: { prompt: { type: 'string' }, duration: { type: 'string', enum: ['4', '8'], default: '4' }, resolution } } }
    await sql`insert into public.media_models (id, display_name, type, kind, status) values (${id}, ${id}, 'video', 'model', 'active')`
    await sql`
      insert into public.media_model_routes (model_id, vendor, vendor_model_id, available, vendor_input_schema)
      values (${id}, 'fal', ${salePath}, true, ${sql.json(schema)})
    `
    await recordCost('fal', salePath, 'resolution=720p', { costUsd: 1, listUsd: 1, percentDiscount: 0 })
    await recordCost('fal', salePath, 'resolution=720p', { costUsd: 0.9, listUsd: 0.9, percentDiscount: 0 })
    const [policy] = await sql<{ since: Date }[]>`select sale_history_since as since from public.media_catalog_policy where id = 'default'`
    await sql`update public.media_catalog_policy set sale_history_since = now() where id = 'default'`
    const oldStyle = { reference_cost_usd: 0.6, tier_key: 'resolution=720p', settings: { duration: '4', resolution: '720p' } }
    await sql`update public.media_model_routes set pricing = ${sql.json(oldStyle as never)} where vendor = 'fal' and vendor_model_id = ${salePath}`
    const early = (await listMediaModels({ q: id })).models.find((x) => x.id === id)
    assert.ok(early, 'listed before its first new cost row')
    assert.equal(early.sale, null, 'no sale before the first row priced the new way')
    clock += 6 * 60_000
    cost[salePath] = 0.8
    await priceRoutes([{ vendor: 'fal', vendor_model_id: salePath, type: 'video', vendor_input_schema: schema }], {
      falItems: 0, falPriced: 0, hfPriced: 0, changed: 0, added: 0,
    })
    const pricing = await listedPricing('fal', salePath, 'video', schema)
    await sql`update public.media_model_routes set pricing = ${sql.json(pricing as never)} where vendor = 'fal' and vendor_model_id = ${salePath}`
    const { models } = await listMediaModels({ q: id })
    await sql`update public.media_catalog_policy set sale_history_since = ${policy!.since} where id = 'default'`
    assert.equal(models.find((x) => x.id === id)?.sale, null, 'no sale against rows from before the switch')
  }

  // A manual list price is scaled to the default length but sale history prices the 5 s row: no label.
  {
    const id = `ledger-sale-manual-${stamp}`
    const salePath = `ledger/sale-manual-${stamp}`
    await sql`insert into public.media_models (id, display_name, type, kind, status) values (${id}, ${id}, 'video', 'model', 'active')`
    await sql`
      insert into public.media_model_routes (model_id, vendor, vendor_model_id, available, vendor_input_schema)
      values (${id}, 'fal', ${salePath}, true, ${sql.json(schemas.fal)})
    `
    await recordCost('fal', salePath, 'resolution=720p', { costUsd: 1, listUsd: 1, percentDiscount: 0 })
    await recordCost('fal', salePath, 'resolution=720p', { costUsd: 0.5, listUsd: 0.5, percentDiscount: 0 })
    const manual = { cost_source: 'manual', reference_cost_usd: 0.2, tier_key: 'resolution=720p', settings: { duration: '2', resolution: '720p' } }
    await sql`update public.media_model_routes set pricing = ${sql.json(manual as never)} where vendor = 'fal' and vendor_model_id = ${salePath}`
    const m = (await listMediaModels({ q: id })).models.find((x) => x.id === id)
    assert.ok(m, 'manual price listed')
    assert.equal(m.sale, null, 'no label on a manual list price')
  }

  // An OkVevo promotion moves list price, label and quote together, with no catalog sync in between.
  {
    const id = `ledger-promo-${stamp}`
    const promoPath = `ledger/promo-${stamp}`
    const schema = schemas.fal
    await sql`insert into public.media_models (id, display_name, type, kind, status) values (${id}, ${id}, 'video', 'model', 'active')`
    await sql`
      insert into public.media_model_routes (model_id, vendor, vendor_model_id, available, vendor_input_schema)
      values (${id}, 'fal', ${promoPath}, true, ${sql.json(schema)})
    `
    clock += 6 * 60_000
    cost[promoPath] = 1
    await priceRoutes([{ vendor: 'fal', vendor_model_id: promoPath, type: 'video', vendor_input_schema: schema }], {
      falItems: 0, falPriced: 0, hfPriced: 0, changed: 0, added: 0,
    })
    const pricing = await listedPricing('fal', promoPath, 'video', schema)
    await sql`update public.media_model_routes set pricing = ${sql.json(pricing as never)} where vendor = 'fal' and vendor_model_id = ${promoPath}`
    const now = async () => {
      const { models } = await listMediaModels({ q: id })
      const q = await quoteMediaModel({ modelOrEndpoint: id, args: { prompt: 'p' }, runId: `promo-${stamp}-${clock++}`, uid: 'ledger-user', canonical: true })
      assert.ok(!('error' in q), JSON.stringify(q))
      return { m: models.find((x) => x.id === id)!, quote: q.holdCredits }
    }
    const before = await now()
    assert.equal(before.quote, before.m.credits, 'list price = quote')
    assert.equal(before.m.sale, null)
    const [promo] = await sql<{ id: string }[]>`
      insert into public.media_price_promotions (name, percent_off, applies_to, model_paths, starts_at, ends_at)
      values ('ledger promo', 20, 'models', ${[id]}, now(), now() + interval '1 hour')
      returning id
    `
    const during = await now()
    assert.ok(during.m.credits < before.m.credits, 'promotion lowers the list price at once')
    assert.equal(during.quote, during.m.credits, 'list price = quote during the promotion')
    assert.deepEqual(during.m.sale && [during.m.sale.was_price_credits, during.m.sale.now_price_credits], [before.m.credits, during.m.credits], 'label matches')
    await sql`update public.media_price_promotions set ended_early_at = now() where id = ${promo!.id}`
    const after = await now()
    assert.deepEqual([after.m.credits, after.quote, after.m.sale], [before.m.credits, before.m.credits, null], 'all three back to normal at once')
  }
  Date.now = realNow
  globalThis.fetch = realFetch
}

console.log('priceSync.ledgercheck: ok')
await sql.end({ timeout: 1 })
