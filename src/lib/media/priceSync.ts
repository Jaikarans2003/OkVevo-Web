/**
 * Live price sync (Decision 19). Every run (10 min) resumes a cursor over all
 * available routes until the deadline: Fal one reference job per model × tier
 * at public pricing (`items` batches of 20), Higgsfield one estimate per
 * route. A change appends a history row (the trigger closes the old one)
 * and sends an ops alert. After vendor_sale_ends_at + 5 min the next run
 * re-estimates that model; billing never trusts the date.
 */
import { sql } from '@/lib/db/client'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'

import { higgsfieldConfigured } from './higgsfieldClient'
import { findHiggsfieldEntry, higgsfieldReferenceCost } from './higgsfieldMap'
import { referenceArgs, tierKeyFor, TIER_AUDIO_KEYS, TIER_STRING_KEYS, type MediaVendor } from './mediaPrice'
import { claimMediaSyncLease, releaseMediaSyncLease, saveMediaSyncCheckpoint } from './syncLease'
import { vendors } from './vendors'

export const PRICE_SYNC_LEASE_ID = 'price'
const BATCH = 20
// ponytail: cartesian tiers capped at 12 per model; raise if a model prices more combinations.
const MAX_TIERS = 12
const SCHEMA_TTL_MS = 6 * 60 * 60_000
const DEADLINE_MS = 50_000

type Json = Record<string, unknown>
type TierValue = string | boolean
type Dim = [string, TierValue[]]

function deref(node: unknown, schemas: Record<string, Json>, seen = new Set<string>()): Json {
  const n = (node && typeof node === 'object' ? node : {}) as Json
  if (typeof n.$ref !== 'string') return n
  const name = n.$ref.split('/').pop() ?? ''
  if (seen.has(name)) return {}
  seen.add(name)
  return deref(schemas[name], schemas, seen)
}

function propertiesOf(node: Json, schemas: Record<string, Json>): Json {
  const out: Json = { ...((node.properties as Json | undefined) ?? {}) }
  for (const child of (node.allOf as unknown[] | undefined) ?? []) {
    Object.assign(out, propertiesOf(deref(child, schemas), schemas))
  }
  return out
}

function enumOf(prop: unknown, schemas: Record<string, Json>): string[] {
  const p = deref(prop, schemas)
  if (Array.isArray(p.enum)) return p.enum.filter((v): v is string => typeof v === 'string')
  for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
    for (const child of (p[key] as unknown[] | undefined) ?? []) {
      const values = enumOf(child, schemas)
      if (values.length) return values
    }
  }
  return []
}

/** Tier dimensions from a Fal queue OpenAPI doc: resolution / quality enums, audio booleans. */
export function tierDimensions(doc: unknown, endpoint: string): Dim[] {
  const root = (doc && typeof doc === 'object' ? doc : {}) as Json
  const schemas = (((root.components as Json | undefined)?.schemas ?? {}) as Record<string, Json>)
  const post = ((root.paths as Record<string, Json> | undefined)?.[`/${endpoint}`]?.post ?? {}) as Json
  const body = ((post.requestBody as Json | undefined)?.content as Json | undefined)?.['application/json'] as
    | Json
    | undefined
  const props = propertiesOf(deref(body?.schema, schemas), schemas)
  const dims: Dim[] = []
  for (const k of TIER_STRING_KEYS) {
    const values = enumOf(props[k], schemas)
    if (values.length) dims.push([k, values])
  }
  for (const k of TIER_AUDIO_KEYS) {
    if (deref(props[k], schemas).type === 'boolean') dims.push([k, [false, true]])
  }
  return dims
}

/** Every tier combination (capped); `[{}]` when the model has no tier inputs. */
export function tierInputs(dims: Dim[]): Array<Record<string, TierValue>> {
  let out: Array<Record<string, TierValue>> = [{}]
  for (const [k, values] of dims) out = out.flatMap((o) => values.map((v) => ({ ...o, [k]: v })))
  return out.slice(0, MAX_TIERS)
}

const dimsCache = new Map<string, { at: number; dims: Dim[] }>()

async function falTierDims(endpoint: string): Promise<Dim[]> {
  const hit = dimsCache.get(endpoint)
  if (hit && Date.now() - hit.at < SCHEMA_TTL_MS) return hit.dims
  let dims: Dim[] = []
  try {
    const res = await fetch(
      `https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=${encodeURIComponent(endpoint)}`,
      { cache: 'no-store' }
    )
    if (res.ok) dims = tierDimensions(await res.json(), endpoint)
  } catch {
    dims = []
  }
  dimsCache.set(endpoint, { at: Date.now(), dims })
  return dims
}

type Observed = { costUsd: number; listUsd: number; percentDiscount: number }

/**
 * Tiered routes get a `default` row at their highest tier cost, like the sheet seed: requests
 * naming only some tier inputs fall back to `default`, and the hold must never sit below the bill.
 */
export function defaultTierCosts(priced: Array<{ path: string; tierKey: string; est: Observed }>) {
  const max = new Map<string, Observed>()
  const hasDefault = new Set(priced.filter((p) => p.tierKey === 'default').map((p) => p.path))
  for (const p of priced) {
    if (hasDefault.has(p.path)) continue
    const cur = max.get(p.path)
    if (!cur || p.est.costUsd > cur.costUsd) max.set(p.path, p.est)
  }
  return [...max].map(([path, est]) => ({ path, est }))
}

/** Append an api history row when the observed cost differs from the active one. */
export async function recordCost(
  vendor: MediaVendor,
  modelPath: string,
  tierKey: string,
  o: Observed
): Promise<'unchanged' | 'new' | 'changed'> {
  const [prev] = await sql<{ cost_usd: string; list_cost_usd: string | null; vendor_discount_pct: string }[]>`
    select cost_usd, list_cost_usd, vendor_discount_pct
      from public.media_vendor_cost_history
     where vendor = ${vendor} and model_path = ${modelPath} and tier_key = ${tierKey}
       and source = 'api' and valid_to is null
     order by valid_from desc
     limit 1
  `
  if (
    prev &&
    Number(prev.cost_usd) === o.costUsd &&
    Number(prev.list_cost_usd ?? prev.cost_usd) === o.listUsd &&
    Number(prev.vendor_discount_pct) === o.percentDiscount
  ) {
    return 'unchanged'
  }
  const pct = Math.min(Math.max(o.percentDiscount, 0), 99.99)
  await sql`
    insert into public.media_vendor_cost_history
      (vendor, model_path, tier_key, list_cost_usd, cost_usd, vendor_discount_pct, vendor_sale, source)
    values (${vendor}, ${modelPath}, ${tierKey}, ${o.listUsd}, ${o.costUsd}, ${pct}, ${pct > 0}, 'api')
  `
  if (!prev) return 'new'
  await sendOpsAlert(
    {
      severity: 'INFO',
      condition: 'media-vendor-cost-change',
      id: `${vendor}:${modelPath}:${tierKey}`,
      text: `${vendor} ${modelPath} [${tierKey}] cost $${Number(prev.cost_usd)} → $${o.costUsd} (list $${o.listUsd}, ${pct}% off)`,
    },
    { nowMs: Date.now(), store: alertStore(sql) }
  )
  return 'changed'
}

export type PriceSyncResult = {
  claimed: boolean
  falItems?: number
  falPriced?: number
  hfPriced?: number
  changed?: number
  added?: number
  cutShort?: boolean
}

export async function runMediaPriceSync(nowMs = Date.now()): Promise<PriceSyncResult> {
  const lease = await claimMediaSyncLease(5 * 60_000, sql, PRICE_SYNC_LEASE_ID)
  if (!lease) return { claimed: false }
  const started = Date.now()
  const cp = (lease.cursor_checkpoint ?? {}) as { cursor?: number; lastRunAt?: string }
  const lastRunAt = new Date(Date.parse(cp.lastRunAt ?? '') || 0)
  const out = { claimed: true, falItems: 0, falPriced: 0, hfPriced: 0, changed: 0, added: 0, cutShort: false }
  const tally = (r: 'unchanged' | 'new' | 'changed') => {
    if (r === 'new') out.added += 1
    if (r === 'changed') out.changed += 1
  }
  const hfOn = higgsfieldConfigured()
  const priceHf = async (path: string) => {
    const entry = findHiggsfieldEntry(path)
    const est = entry ? await higgsfieldReferenceCost(entry) : null
    if (!est) return
    out.hfPriced += 1
    tally(await recordCost('higgsfield', path, 'default', { ...est, percentDiscount: 0 }))
  }
  try {
    const routes = await sql<{ vendor: MediaVendor; vendor_model_id: string; type: 'image' | 'video' }[]>`
      select r.vendor, r.vendor_model_id, m.type
        from public.media_model_routes r
        join public.media_models m on m.id = r.model_id
       where r.available
       order by r.vendor, r.vendor_model_id
    `

    const saleEnded = await sql<{ model_path: string }[]>`
      select distinct model_path from public.media_vendor_cost_history
       where vendor = 'higgsfield' and vendor_sale_ends_at is not null
         and vendor_sale_ends_at + interval '5 minutes' <= now()
         and vendor_sale_ends_at + interval '5 minutes' > ${lastRunAt}
    `
    if (hfOn) for (const r of saleEnded) await priceHf(r.model_path)

    // ponytail: one cursor walks every route (~120 Fal or ~60 HF routes per 50 s run), so a full
    // refresh takes several runs; split the cursor per vendor if Fal needs a faster cycle.
    const total = routes.length
    let cursor = total ? (cp.cursor ?? 0) % total : 0
    let done = 0
    type Route = (typeof routes)[number]
    const priceFal = async (fal: Route[]) => {
      const dims = await Promise.all(fal.map((r) => falTierDims(r.vendor_model_id)))
      const items = fal.flatMap((r, j) =>
        tierInputs(dims[j]!).map((tier) => {
          const input = { ...referenceArgs(r.type), ...tier }
          return { path: r.vendor_model_id, tierKey: tierKeyFor(input), input }
        })
      )
      out.falItems += items.length
      const priced: Array<{ path: string; tierKey: string; est: Observed }> = []
      const unpriced = new Set<string>()
      for (let i = 0; i < items.length; i += BATCH) {
        const batch = items.slice(i, i + BATCH)
        const estimates = await vendors.fal.estimateCost(batch.map((b) => ({ model: b.path, args: b.input })))
        for (const [j, est] of estimates.entries()) {
          if (!est) {
            unpriced.add(batch[j]!.path)
            continue
          }
          out.falPriced += 1
          priced.push({ path: batch[j]!.path, tierKey: batch[j]!.tierKey, est })
          tally(await recordCost('fal', batch[j]!.path, batch[j]!.tierKey, est))
        }
      }
      for (const d of defaultTierCosts(priced.filter((p) => !unpriced.has(p.path)))) tally(await recordCost('fal', d.path, 'default', d.est))
    }
    const priceChunk: Record<MediaVendor, (rows: Route[]) => Promise<void>> = {
      fal: priceFal,
      higgsfield: async (rows) => {
        if (hfOn) for (const r of rows) await priceHf(r.vendor_model_id)
      },
    }
    while (done < total && Date.now() - started < DEADLINE_MS) {
      const chunk = Array.from({ length: Math.min(10, total - done) }, (_, k) => routes[(cursor + k) % total]!)
      for (const [v, price] of Object.entries(priceChunk)) await price(chunk.filter((r) => r.vendor === v))
      cursor = (cursor + chunk.length) % total
      done += chunk.length
    }
    out.cutShort = done < total

    await saveMediaSyncCheckpoint(
      { cursor, lastRunAt: new Date(nowMs).toISOString() },
      sql,
      PRICE_SYNC_LEASE_ID
    )
    return out
  } finally {
    await releaseMediaSyncLease(sql, PRICE_SYNC_LEASE_ID)
  }
}
