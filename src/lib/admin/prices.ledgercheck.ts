/**
 * Prices on /admin: an edit is shown first and saved as a new line, campaigns in credits, dollars
 * and percent, on and off, the price tester, the check of the vendors' prices (pretend vendors),
 * and the loader next to prices typed by hand. Local Supabase.
 * Run: npx tsx src/lib/admin/prices.ledgercheck.ts
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

process.env.OKVEVO_ENV ??= 'local'
process.env.DATABASE_URL ??= 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
process.env.FIRESTORE_EMULATOR_HOST ??= 'localhost:0'
process.env.FAL_KEY ??= 'ledgercheck-key'
process.env.CRON_SECRET = 'ledgercheck-cron'
process.env.ADMIN_EMAILS = 'boss@okvevo.test'

const { NextRequest } = await import('next/server')
const { sql } = await import('@/lib/db/client')
const { auth } = await import('@/lib/firebase-admin')
const { listCatalog, listProducts } = await import('@/lib/media/products')
const { seedProduct } = await import('@/lib/media/priceTable.fixture')
const { checkVendorCosts, pauses } = await import('@/lib/media/vendorCosts')
const { vendors } = await import('@/lib/media/vendors')
const { ensureUserAndBilling } = await import('@/lib/db/wallet')
const { adminModels, changePrices, readEdit, switchModels, testPrice } = await import('./models')
const pricesRoute = await import('@/app/api/admin/prices/route')
const quoteRoute = await import('@/app/api/gateway/media/quote/route')
const cronRoute = await import('@/app/api/cron/media-vendor-costs/route')
type VendorCost = import('@/lib/media/vendors').VendorCost

const stamp = Date.now().toString(16)
auth.verifyIdToken = (async (t: string) => (t === 'boss' ? { uid: 'boss', email: 'boss@okvevo.test', email_verified: true } : { uid: t })) as unknown as typeof auth.verifyIdToken
const user = `prices-${stamp}`
await ensureUserAndBilling(sql, user, { plan: 'pro', planStatus: 'active', currentPeriodEnd: new Date(Date.now() + 30 * 864e5) })

const id = `prices-${stamp}`
const paths = { a: `prices/a-${stamp}`, b: `prices/b-${stamp}`, c: `prices/c-${stamp}` }
const seconds = { duration: { type: 'integer', minimum: 3, maximum: 15, default: 5 } }
const size = { resolution: { type: 'string', enum: ['720p', '1080p'], default: '720p' } }
await seedProduct(sql, id, [
  { vendor: 'fal', path: paths.a, properties: { ...seconds, ...size }, lines: [{ meter: 'output_second', usd: 0.1, when: { resolution: '720p' } }, { meter: 'output_second', usd: 0.2, when: { resolution: '1080p' } }] },
  { vendor: 'higgsfield', path: paths.b, job: 'edit', properties: { video_url: { type: 'string' } }, required: ['video_url'], measure: { seconds: 'video', settings: { length: { from: 'input_video_second', bands: [[10, 'short'], [30, 'long']] } } }, lines: [{ meter: 'request', usd: 0.2, when: { length: 'short' } }, { meter: 'request', usd: 0.5, when: { length: 'long' } }] },
])
await sql`update public.media_vendor_models set example = ${sql.json({ settings: {}, usage: { settings: { resolution: '720p' }, amounts: { output_second: 5 } } })} where vendor_model_id = ${paths.a}`
const other = await seedProduct(sql, `prices-other-${stamp}`, [{ vendor: 'fal', path: paths.c, lines: [{ meter: 'request', usd: 0.3 }] }])
const models = async (pid = id) => (await adminModels()).products.find((p) => p.id === pid)!.models
const model = async (p: string) => (await models(p === paths.c ? other : id)).find((m) => m.path === p)!
const line = async (p: string, v?: string) => (await model(p)).lines.find((l) => !v || Object.values(l.when)[0] === v)!
const quote = async (args: Record<string, unknown> = {}) => {
  const res = await quoteRoute.POST(new NextRequest('http://localhost/api/gateway/media/quote', { method: 'POST', headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: id, args: { prompt: 'x', duration: 5, ...args } }) }))
  return ((await res.json()) as { credits?: number }).credits ?? res.status
}
const refused = (run: () => unknown, says: RegExp) => assert.rejects(async () => run(), says)

// --- What the page shows is what a quote costs ---
{
  const l = await line(paths.a, '720p')
  assert.deepEqual([l.credits, l.example.costUsd, l.example.credits, l.example.normal, l.example.loss], [200, 0.5, 1000, 1000, 0])
  assert.equal(await quote(), 1000)
  assert.equal((await line(paths.a, '1080p')).example.credits, await quote({ resolution: '1080p' }))
  const long = await line(paths.b, 'long')
  assert.deepEqual([long.example.unit, long.example.credits], [true, 1000], 'a line only a long file reaches shows one unit')
}

// --- An edit: shown first, then saved as a new line ---
{
  const old = await line(paths.a, '720p')
  const call = async (method: 'GET' | 'POST', edit: unknown, token = 'boss') => {
    const q = method === 'GET' ? `?edit=${encodeURIComponent(JSON.stringify(edit))}` : ''
    const res = await pricesRoute[method](new NextRequest(`http://localhost/api/admin/prices${q}`, { method, headers: { host: 'localhost', origin: 'http://localhost', authorization: `Bearer ${token}` }, ...(method === 'POST' ? { body: JSON.stringify(edit) } : {}) }))
    return { status: res.status, body: res.status === 404 ? null : ((await res.json()) as { error?: string; changes?: Awaited<ReturnType<typeof changePrices>> }) }
  }
  const edit = { lines: [old.id], usd: 0.12 }
  const seen = await call('GET', edit)
  const c = seen.body!.changes![0]!
  assert.deepEqual([c.before.usd, c.after.usd, c.exampleBefore.credits, c.exampleAfter.credits, c.exampleAfter.loss], [0.1, 0.12, 1000, 1200, 0])
  assert.deepEqual([(await line(paths.a, '720p')).id, await quote()], [old.id, 1000], 'looking changes nothing')
  assert.equal((await call('POST', edit, user)).status, 404)
  assert.equal(await quote(), 1000)
  assert.equal((await call('POST', edit)).status, 200)
  const now = await line(paths.a, '720p')
  assert.deepEqual([now.usd, now.changedBy, await quote(), await quote({ resolution: '1080p' })], [0.12, 'boss@okvevo.test', 1200, 2000])
  const [closed] = await sql`select cost_usd::float8 as usd, valid_to is not null as closed from public.media_prices where id = ${old.id}`
  assert.deepEqual([closed!.usd, closed!.closed], [0.1, true], 'the old line is kept as it was')
  const again = await call('POST', edit)
  assert.deepEqual([again.status, again.body!.error], [409, 'This price was changed in the meantime. Load the page again.'])
  assert.equal((await call('POST', { lines: [now.id], usd: 0.12 })).status, 400, 'the same price again is no edit')
  for (const [bad, says] of [[{}, /Choose/], [{ lines: ["x'; drop"] , usd: 1 }, /Choose/], [{ lines: [now.id] }, /nothing/], [{ lines: [now.id], usd: 0 }, /above 0/], [{ lines: [now.id], usd: '1' }, /above 0/], [{ lines: [now.id], campaign: { percentOff: 100 } }, /less than 100/],
    [{ lines: [now.id], campaign: { credits: 5, usd: 1 } }, /credits, dollars or percent/], [{ lines: [now.id], campaign: { credits: -5 } }, /above 0/], [{ lines: [now.id], campaign: { credits: 5 }, lastDay: '2020-01-01' }, /past/], [{ lines: [now.id], campaign: { credits: 5 }, lastDay: 'soon' }, /not a date/],
    [{ lines: [now.id, old.id], usd: 1 }, /one line/], [{ lines: [now.id, old.id], campaign: { credits: 1 } }, /percentage/]] as const) {
    const r = await call('POST', bad)
    assert.equal(r.status, 400, JSON.stringify(bad))
    assert.match(r.body!.error!, says)
  }
  assert.equal((await line(paths.a, '720p')).id, now.id)
  // Somebody else is saving the same price right now: wait for them, then refuse.
  const theirs = sql.begin(async (tx) => {
    await tx`insert into public.media_prices (vendor, vendor_model_id, meter, when_settings, cost_usd, changed_by) values ('fal', ${paths.a}, 'output_second', '{"resolution":"720p"}', 0.13, 'other@x')`
    await new Promise((r) => setTimeout(r, 300))
  })
  await new Promise((r) => setTimeout(r, 100))
  await refused(() => changePrices(readEdit({ lines: [now.id], usd: 0.14 }), 'boss@okvevo.test'), /changed in the meantime/)
  await theirs
  assert.equal((await line(paths.a, '720p')).usd, 0.13)
  await changePrices(readEdit({ lines: [(await line(paths.a, '720p')).id], usd: 0.1 }), 'boss@okvevo.test')
}

// --- Campaigns ---
{
  const set = async (v: string, campaign: unknown, lastDay?: string) => (await changePrices(readEdit({ lines: [(await line(paths.a, v)).id], campaign, lastDay }), 'boss@okvevo.test'))[0]!
  const inCredits = await set('720p', { credits: 150 })
  assert.deepEqual([inCredits.exampleBefore.credits, inCredits.exampleAfter.credits, inCredits.exampleAfter.normal, inCredits.exampleAfter.loss, await quote()], [1000, 750, 1000, 0, 750])
  const sale = (await listCatalog({})).models.find((m) => m.id === id)!.sale
  assert.equal(sale?.now_price_credits, 750, 'the app shows it as a sale')
  assert.equal((await set('720p', { usd: 0.16 })).after.campaign, 160)
  assert.equal(await quote(), 800)
  const below = await set('720p', { percentOff: 60 })
  assert.deepEqual([below.after.campaign, below.exampleAfter.credits, below.exampleAfter.loss, await quote()], [80, 400, 100, 400], '400 credits for a job that costs 500: 100 lost, and it can be saved')
  // The whole model in percent, with a last day in India.
  const all = (await models()).flatMap((m) => m.lines.map((l) => l.id))
  assert.equal(all.length, 4)
  const day = new Date(Date.now() + 5.5 * 3600e3 + 3 * 864e5).toISOString().slice(0, 10)
  const changes = await changePrices(readEdit({ lines: all, campaign: { percentOff: 10 }, lastDay: day }), 'boss@okvevo.test')
  assert.deepEqual([changes.length, new Set(changes.map((c) => c.after.endsAt)).size, changes[0]!.after.endsAt], [4, 1, new Date(Date.parse(`${day}T18:30:00Z`)).toISOString()])
  assert.deepEqual([await quote(), await quote({ resolution: '1080p' })], [900, 1800])
  // A new cost keeps the campaign that runs.
  const kept = (await changePrices(readEdit({ lines: [(await line(paths.a, '1080p')).id], usd: 0.3 }), 'boss@okvevo.test'))[0]!
  assert.deepEqual([kept.after.campaign, new Date(kept.after.endsAt!).toISOString(), await quote({ resolution: '1080p' })], [360, changes[0]!.after.endsAt, 1800])
  // Over: the normal price by itself, on the page and in the quote.
  await sql`insert into public.media_prices (vendor, vendor_model_id, meter, when_settings, cost_usd, campaign_credits, campaign_ends_at, changed_by) values ('fal', ${paths.a}, 'output_second', '{"resolution":"720p"}', 0.1, 50, now() - interval '1 minute', 'test')`
  assert.deepEqual([(await line(paths.a, '720p')).campaignCredits, (await line(paths.a, '720p')).example.credits, await quote()], [null, 1000, 1000])
  await changePrices(readEdit({ lines: (await models()).flatMap((m) => m.lines).filter((l) => l.campaignCredits != null).map((l) => l.id), campaign: null }), 'boss@okvevo.test')
  assert.equal(await quote({ resolution: '1080p' }), 3000)
  assert.ok((await models()).flatMap((m) => m.lines).every((l) => l.campaignCredits === null))
  assert.equal((await listCatalog({})).models.find((m) => m.id === id)!.sale, null)
}

// --- On and off ---
{
  const ids = (await models()).map((m) => m.id)
  assert.equal(await switchModels(ids, false, 'boss@okvevo.test'), 2)
  assert.deepEqual([(await listProducts({ id })).length, await quote() === 1000, (await model(paths.a)).status, (await model(paths.a)).offBy], [0, false, 'Off', 'boss@okvevo.test'])
  assert.equal(await switchModels(ids, false, 'other@x'), 0, 'already off: who did it stays')
  assert.equal(await switchModels(ids, true, 'boss@okvevo.test'), 2)
  assert.deepEqual([await quote(), (await model(paths.a)).status, (await model(paths.a)).offBy], [1000, 'On', null])
  await refused(() => switchModels(['x'], true, 'x'), /Choose/)
  await refused(() => switchModels(ids, 'off', 'x'), /Choose/)
}

// --- The vendors' prices of today, with pretend vendors ---
let listed: (path: string, args: Record<string, unknown>) => VendorCost | null = () => null
let base: { usd: number; unit: string } | null = null
let asked = 0
for (const v of Object.values(vendors)) {
  v.estimateCost = async (items) => (asked++, items.map((i) => listed(i.model, i.args)))
  v.basePrice = async () => base
}
pauses.ms = 0
const alerts = async (condition: string, about: string) => (await sql`select 1 from public.ops_alerts where data ->> 'condition' = ${condition} and data ->> 'id' = ${about}`).length
{
  const [low, high] = [await line(paths.a, '720p'), await line(paths.a, '1080p')]
  const usd = (n: number, percentDiscount = 0): VendorCost => ({ listUsd: n, costUsd: n * (1 - percentDiscount / 100), percentDiscount })
  // A sale at the vendor: noted, no alert, no change of our price.
  listed = (p, a) => (p === paths.a ? usd(a.resolution === '1080p' ? 1.5 : 0.5, 40) : null)
  let r = await checkVendorCosts({ path: paths.a })
  assert.deepEqual([r.models, r.compared, r.up, r.leftOver], [1, 2, 0, 0])
  assert.deepEqual([(await line(paths.a, '720p')).now?.usd, (await line(paths.a, '720p')).now?.percentOff, await quote()], [0.1, 40, 1000])
  assert.equal(await alerts('media-vendor-cost-up', low.id), 0, 'a sale is no alert')
  // One cost goes up by 20%.
  listed = (p, a) => (p === paths.a ? usd(a.resolution === '1080p' ? 1.5 : 0.6) : null)
  r = await checkVendorCosts({ path: paths.a })
  assert.equal(r.up, 1)
  assert.deepEqual([(await line(paths.a, '720p')).now?.usd, (await line(paths.a, '1080p')).now?.usd, (await line(paths.a, '720p')).usd, await quote()], [0.12, 0.3, 0.1, 1000], 'shown, and nothing changes by itself')
  assert.deepEqual([await alerts('media-vendor-cost-up', low.id), await alerts('media-vendor-cost-up', high.id)], [1, 0])
  await sql`delete from public.ops_alerts where data ->> 'id' = ${low.id}`
  await checkVendorCosts({ path: paths.a })
  assert.equal(await alerts('media-vendor-cost-up', low.id), 0, 'told once per rise')
  listed = (p, a) => (p === paths.a ? usd(a.resolution === '1080p' ? 1.5 : 0.7) : null)
  await checkVendorCosts({ path: paths.a })
  assert.equal(await alerts('media-vendor-cost-up', low.id), 1, 'and again when it rises further')
  // The admin takes over the new cost: no longer red.
  await changePrices(readEdit({ lines: [low.id], usd: 0.14 }), 'boss@okvevo.test')
  assert.deepEqual([(await line(paths.a, '720p')).now?.usd, await quote()], [0.14, 1400])

  // No free estimate: the base price, and a word when that goes up.
  listed = () => null
  base = { usd: 0.3, unit: 'request' }
  await checkVendorCosts({ path: paths.c })
  assert.deepEqual([(await model(paths.c)).check?.estimated, (await model(paths.c)).check?.base], [false, { usd: 0.3, unit: 'request', first_usd: 0.3 }])
  base = { usd: 0.4, unit: 'request' }
  await checkVendorCosts({ path: paths.c })
  assert.deepEqual((await model(paths.c)).check?.base, { usd: 0.4, unit: 'request', first_usd: 0.3 })
  assert.equal(await alerts('media-vendor-base-price-up', `${other}-text`), 1)

  // Out of time: the rest is left for the next run, longest ago first.
  asked = 0
  const none = await checkVendorCosts({ budgetMs: -1 })
  assert.deepEqual([none.models, asked], [0, 0])
  assert.ok(none.leftOver >= 3)
  const cron = (secret?: string) => cronRoute.POST(new NextRequest('http://localhost/api/cron/media-vendor-costs', { method: 'POST', headers: secret ? { authorization: `Bearer ${secret}` } : {} }))
  assert.deepEqual([(await cron()).status, (await cron('wrong')).status, (await cron('ledgercheck-cron')).status], [401, 401, 200])
}

// --- A colour for every price, the vendor's sale next to it, the page of the vendor, my changes ---
{
  const hue = `prices-hue-${stamp}`
  const names = ['ok', 'up', 'high', 'losing', 'campaign', 'unknown', 'unsure', 'tiny'] as const
  const at = (n: string) => `prices/hue-${n}-${stamp}`
  await seedProduct(sql, hue, names.map((n) => ({ vendor: n === 'high' ? ('higgsfield' as const) : ('fal' as const), path: at(n), properties: seconds, lines: [{ meter: 'output_second', usd: n === 'tiny' ? 0.001 : 0.1 }] })))
  const one = async (n: string) => (await models(hue)).find((m) => m.path === at(n))!
  const sale = async (n: string, percentOff: number) => changePrices(readEdit({ lines: [(await one(n)).lines[0]!.id], campaign: { percentOff } }), 'boss@okvevo.test')
  // Everyday job: 5 seconds, $0.50 at our saved cost, 1,000 credits = $1.
  const answers: Record<string, VendorCost | null> = {
    [at('ok')]: { listUsd: 0.501, costUsd: 0.2505, percentDiscount: 50 }, [at('up')]: { listUsd: 0.6, costUsd: 0.6, percentDiscount: 0 }, [at('high')]: { listUsd: 0.4, costUsd: 0.4, percentDiscount: 0 },
    [at('losing')]: { listUsd: 0.5, costUsd: 0.45, percentDiscount: 10 }, [at('campaign')]: { listUsd: 0.5, costUsd: 0.25, percentDiscount: 50 }, [at('unknown')]: null, [at('unsure')]: { listUsd: 0.5, costUsd: null, percentDiscount: null },
    [at('tiny')]: { listUsd: 0.005, costUsd: 0.005, percentDiscount: 0 },
  }
  listed = (p) => answers[p] ?? null
  base = { usd: 0.05, unit: 'seconds' }
  await sale('losing', 60) // $0.40 for a job that we are billed $0.45 for
  await sale('campaign', 60) // $0.40: fine at $0.25, a loss at $0.50
  await sale('tiny', 60) // $0.004 for a job that costs $0.005: also a loss when it is less than the vendor's rounding
  const check = () => Promise.all(names.map((n) => checkVendorCosts({ path: at(n) })))
  await check()
  const flags = async () => Object.fromEntries(await Promise.all(names.map(async (n) => [n, (await one(n)).lines[0]!.flag])))
  assert.deepEqual(await flags(), { ok: 'green', up: 'yellow', high: 'blue', losing: 'red', campaign: 'yellow', unknown: 'grey', unsure: 'green', tiny: 'red' })
  const now = async (n: string) => (await one(n)).lines[0]!.now
  assert.deepEqual([(await now('ok'))!.usd, (await now('ok'))!.percentOff, (await now('ok'))!.billed], [0.1, 50, 0.05], 'full price, sale, what we are billed')
  assert.deepEqual([(await now('up'))!.usd, (await now('up'))!.saleSince], [0.12, null])
  assert.deepEqual([(await now('unsure'))!.usd, (await now('unsure'))!.percentOff, (await now('unsure'))!.billed], [0.1, null, null], 'the vendor cannot say its discount: unknown, not 0')
  assert.equal(await now('unknown'), null, 'no estimate: unknown, never a guess')
  // The dates stay from check to check, and go when the sale or the rise ends.
  const [sold, rose] = [(await now('ok'))!.saleSince, (await now('up'))!.upSince]
  assert.ok(sold && rose)
  await new Promise((r) => setTimeout(r, 20))
  await check()
  assert.deepEqual([(await now('ok'))!.saleSince, (await now('up'))!.upSince], [sold, rose], 'the date we first saw it')
  answers[at('ok')] = { listUsd: 0.5, costUsd: 0.5, percentDiscount: 0 }
  await check()
  assert.deepEqual([(await now('ok'))!.percentOff, (await now('ok'))!.saleSince], [0, null], 'over: the label goes')
  // The estimate is gone: the old answer is no answer.
  answers[at('up')] = null
  await check()
  assert.deepEqual([(await one('up')).lines[0]!.flag, await now('up')], ['grey', null])
  assert.equal(await alerts('media-vendor-cost-up', (await one('ok')).lines[0]!.id), 0, 'a sale sends no alert')

  assert.deepEqual([(await one('ok')).url, (await one('high')).url], [`https://fal.ai/models/${at('ok')}`, `https://open.higgsfield.ai/models/${at('high')}/playground`])
  await changePrices(readEdit({ lines: [(await one('high')).lines[0]!.id], usd: 0.08 }), 'boss@okvevo.test')
  const high = await one('high')
  assert.equal(high.lines[0]!.flag, 'green', 'the new cost is the vendor price')
  assert.deepEqual(high.changes.map((c) => [c.meter, c.from, c.to, c.by]), [['output_second', 0.1, 0.08, 'boss@okvevo.test']])
  assert.ok(Date.now() - Date.parse(high.changes[0]!.at) < 60_000)
  assert.deepEqual((await one('losing')).changes, [], 'a campaign is no new cost')
}

// --- The price tester ---
{
  const a = await model(paths.a)
  listed = () => ({ listUsd: 2, costUsd: 1, percentDiscount: 50 })
  const t = await testPrice({ id: a.id, settings: { resolution: '1080p', duration: 10 }, live: true })
  assert.deepEqual([t.costUsd, t.credits, t.live], [3, 6000, { usd: 2, percentOff: 50, ours: 3, sampleFiles: false }])
  assert.equal(t.credits, await quote({ resolution: '1080p', duration: 10 }))
  const b = await model(paths.b)
  assert.deepEqual([(await testPrice({ id: b.id, settings: {}, seconds: 12 })).credits, (await testPrice({ id: b.id, settings: {}, seconds: 8 })).credits], [1000, 400])
  await refused(() => testPrice({ id: b.id, settings: {}, seconds: 40 }), /no price/)
  await refused(() => testPrice({ id: a.id, settings: { resolution: '8k' } }), /no price/)
}

// --- The loader next to prices typed by hand ---
{
  const dir = mkdtempSync(path.join(tmpdir(), 'price-load-'))
  const [x, y] = [`load/x-${stamp}`, `load/y-${stamp}`]
  const entry = (p: string, usd: number) => ({ product: `load-${stamp}`, vendor: 'fal', path: p, job: 'text', source: 'typed text', prices: [{ meter: 'output_second', when: { resolution: '720p' }, usd, per: 1 }, { meter: 'output_second', when: { resolution: '1080p' }, usd: usd * 2, per: 1 }] })
  for (const p of [x, y]) writeFileSync(path.join(dir, `fal__${p.replaceAll('/', '__')}.json`), JSON.stringify({ type: 'object', properties: { prompt: { type: 'string' }, ...seconds, ...size }, required: ['prompt'] }))
  const load = (entries: object[], ...more: string[]) => {
    writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ products: { [`load-${stamp}`]: { name: `Load ${stamp}`, type: 'video', description: '' } }, models: entries }))
    return execFileSync('npx', ['tsx', 'scripts/media-price-load.ts', path.join(dir, 'models.json'), '--schemas', dir, '--apply', ...more], { encoding: 'utf8', env: process.env })
  }
  const open = async (p: string) => (await sql<{ v: string; usd: number; campaign: number | null }[]>`select when_settings ->> 'resolution' as v, cost_usd::float8 as usd, campaign_credits::float8 as campaign, id from public.media_prices where vendor_model_id = ${p} and valid_to is null order by cost_usd`)
  load([entry(x, 0.1), entry(y, 0.2)])
  assert.deepEqual((await open(x)).map((r) => r.usd), [0.1, 0.2])
  const ids = (await models(`load-${stamp}`)).find((m) => m.path === x)!.lines
  await changePrices(readEdit({ lines: [ids.find((l) => l.when.resolution === '720p')!.id], usd: 0.15 }), 'boss@okvevo.test')
  await changePrices(readEdit({ lines: [ids.find((l) => l.when.resolution === '1080p')!.id], campaign: { credits: 300 } }), 'boss@okvevo.test')
  // One model only: the others stay, whatever the file says about them.
  load([entry(x, 0.11)], '--model', x)
  assert.equal((await open(y)).length, 2)
  assert.deepEqual((await open(x)).map((r) => [r.usd, r.campaign]), [[0.15, null], [0.22, 300]], 'a typed cost stays, a new cost keeps the campaign')
  const said = load([entry(x, 0.11)])
  assert.match(said, /kept \$0\.15, typed in \/admin by boss@okvevo\.test; the file says \$0\.11/)
  assert.match(said, new RegExp(`no longer in the file, not sold any more: ${y}`))
  assert.deepEqual([(await open(y)).length, (await open(x)).length, (await models(`load-${stamp}`)).find((m) => m.path === y)!.status], [0, 2, 'No price'])
  assert.equal((await listProducts({ path: y })).length, 0)
}

await sql.end({ timeout: 1 })
console.log('prices.ledgercheck: ok')
