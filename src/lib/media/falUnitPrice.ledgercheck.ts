/**
 * A fal model with no request estimate is priced from its live unit price, the same way in
 * the quote, the model list and price sync; the quote says "up to" and the real bill is charged.
 * Real fal adapter, only fetch stubbed. Run: npx tsx src/lib/media/falUnitPrice.ledgercheck.ts
 */
import assert from 'node:assert/strict'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'

const { sql } = await import('@/lib/db/client')
const { ensureUserAndBilling, getBillingByUserId, updateJob } = await import('@/lib/db/wallet')
const { grantCredits, reconcileCredits, reserveCredits } = await import('@/lib/gateway/debit')
const { captureCreditsOn } = await import('@/lib/gateway/captureCredits')
const { priceRoutes } = await import('./priceSync')
const { listedPricing } = await import('./catalogSync')
const { listMediaModels } = await import('./catalogApi')
const { quoteMediaModel } = await import('./quote')
const { FAL_PAGES } = await import('@/lib/fal/quantity')

let unitPrice = 0.1
globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input)
  if (url === 'https://api.fal.ai/v1/models/pricing/estimate') {
    const items = (JSON.parse(String(init?.body)) as { items: Array<{ endpoint_id: string }> }).items
    return Response.json({
      status: 'partial',
      confidence: 'unavailable',
      items: items.map((i, index) => ({
        index,
        endpoint_id: i.endpoint_id,
        status: 'unavailable',
        error: { type: 'not_supported', message: 'The endpoint does not support request estimates yet.', errors: [] },
        cost_total: null,
        per_request: null,
      })),
    })
  }
  if (url.startsWith('https://api.fal.ai/v1/models/pricing?')) {
    return Response.json({ prices: [{ endpoint_id: 'x', unit_price: unitPrice, unit: 'seconds', currency: 'USD' }], has_more: false })
  }
  throw new Error(`no network in ledgercheck: ${url}`)
}) as typeof fetch
const realNow = Date.now
let clock = 0
Date.now = () => realNow() + clock // unit price cached 10 min, live estimate 5 min

const stamp = realNow().toString(16)
const id = `ledger-unit-price-${stamp}`
// Price history is append-only, so each run prices its own endpoint with Happy Horse's page rates.
const path = `ledger/happy-horse-${stamp}/text-to-video`
FAL_PAGES[path] = FAL_PAGES['alibaba/happy-horse/text-to-video']!
const schema = {
  json_schema: {
    required: ['prompt'],
    properties: {
      prompt: { type: 'string' },
      duration: { type: 'integer', enum: [3, 5, 10], default: 5 },
      resolution: { type: 'string', enum: ['720p', '1080p'], default: '1080p' },
      aspect_ratio: { type: 'string', enum: ['16:9', '9:16'], default: '16:9' },
    },
  },
}
await sql`insert into public.media_models (id, display_name, type, kind, status) values (${id}, ${id}, 'video', 'model', 'active')`
await sql`
  insert into public.media_model_routes (model_id, vendor, vendor_model_id, available, vendor_input_schema)
  values (${id}, 'fal', ${path}, true, ${sql.json(schema)})
  on conflict (vendor, vendor_model_id) do update set model_id = excluded.model_id, available = true, vendor_input_schema = excluded.vendor_input_schema
`

/** One price-sync run, then the catalog sync's listed price, then the list and a quote. */
async function priced() {
  clock += 11 * 60_000
  await priceRoutes([{ vendor: 'fal', vendor_model_id: path, type: 'video', vendor_input_schema: schema }], {
    falItems: 0, falPriced: 0, hfPriced: 0, changed: 0, added: 0,
  })
  const pricing = await listedPricing('fal', path, 'video', schema)
  assert.ok(pricing, 'listed from the live unit price')
  await sql`update public.media_model_routes set pricing = ${sql.json(pricing as never)} where vendor = 'fal' and vendor_model_id = ${path}`
  const model = (await listMediaModels({ q: id })).models.find((m) => m.id === id)
  assert.ok(model, 'in the model list')
  const quote = await quoteMediaModel({ modelOrEndpoint: id, args: { prompt: 'p' }, runId: `unit-${clock}`, uid: 'ledger-user', canonical: true })
  assert.ok(!('error' in quote), JSON.stringify(quote))
  const [synced] = await sql<{ cost_usd: string }[]>`
    select cost_usd from public.media_vendor_cost_history
     where vendor = 'fal' and model_path = ${path} and tier_key = ${pricing.tier_key} and source = 'api' and valid_to is null
  `
  return { pricing, model, quote, syncedUsd: Number(synced?.cost_usd) }
}

// 1080p default at 2 × the 720p unit price (page), × 5 s.
const first = await priced()
assert.ok(Math.abs(first.pricing.reference_cost_usd - unitPrice * 2 * 5) < 1e-9, 'unit price × seconds × page rate')
assert.equal(first.syncedUsd, first.pricing.reference_cost_usd, 'price sync records the same cost')
assert.equal(first.quote.holdCredits, first.model.credits, 'quote = list price')
assert.equal(first.quote.chosen.upTo, true, 'quote is "up to"')
assert.equal(first.model.sale, null)

// The unit price halves: list, quote and sale label all follow.
unitPrice = 0.05
const second = await priced()
assert.ok(second.model.credits < first.model.credits, 'lower list price')
assert.equal(second.quote.holdCredits, second.model.credits, 'quote = list price')
assert.equal(second.syncedUsd, second.pricing.reference_cost_usd)
assert.deepEqual(
  second.model.sale && [second.model.sale.was_price_credits, second.model.sale.now_price_credits],
  [first.model.credits, second.model.credits],
  'label: was = earlier list price, now = list price shown'
)

// The real bill is below the hold: the difference goes back once.
{
  const uid = `ledger-unit-price-user-${stamp}`
  const requestId = `${uid}-hold`
  const hold = second.quote.holdCredits
  await ensureUserAndBilling(sql, uid, {
    plan: 'starter',
    planStatus: 'active',
    allocationBalance: 0,
    topUpBalance: 0,
    currentPeriodEnd: new Date(realNow() + 30 * 864e5),
  })
  await grantCredits({ uid, amount: hold, reason: 'ledgercheck', bucket: 'topUp', requestId: `${uid}-top` })
  await reserveCredits({ uid, requestId, provider: 'fal', estimatedCredits: hold })
  await updateJob(sql, requestId, { status: 'submitted' })
  await reconcileCredits({ requestId, actualCredits: hold, provider: 'fal' })
  const billed = Math.floor(hold / 2)
  const r = await captureCreditsOn({ requestId, falUsd: second.pricing.reference_cost_usd / 2, falCredits: billed })
  assert.equal(r.refund, hold - billed)
  const again = await captureCreditsOn({ requestId, falUsd: second.pricing.reference_cost_usd / 2, falCredits: billed })
  assert.equal(again.skipped, true, 'second capture is a no-op')
  assert.equal((await getBillingByUserId(sql, uid))?.topUpBalance, hold - billed, 'refunded once')
}

await sql`update public.media_model_routes set available = false where vendor = 'fal' and vendor_model_id = ${path}`
await sql.end({ timeout: 5 })
console.log('falUnitPrice.ledgercheck: ok')
