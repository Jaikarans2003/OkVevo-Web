/**
 * Live price sync (Decision 19). Every run (10 min) resumes a cursor over all
 * available routes until the deadline, estimating the request each route's
 * list price is for (its defaults and default length): Fal once per price tier
 * (`items` batches of 20), Higgsfield once per route. A change appends a history row (the trigger closes the old one)
 * and sends an ops alert. After vendor_sale_ends_at + 5 min the next run
 * re-estimates that model; billing never trusts the date.
 */
import { sql } from '@/lib/db/client'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'

import { higgsfieldConfigured } from './higgsfieldClient'
import { listedRequest, type RouteSchema } from './canonical'
import { liveRouteCost, tierKeyFor, TIER_AUDIO_KEYS, TIER_STRING_KEYS, type MediaVendor } from './mediaPrice'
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

export type PricedRoute = {
  vendor: MediaVendor
  vendor_model_id: string
  type: 'image' | 'video'
  vendor_input_schema: RouteSchema | null
}
type Tally = { falItems: number; falPriced: number; hfPriced: number; changed: number; added: number }

/** The vendor body the route's list price is for (defaults and default length); null if it has none. */
function listedBody(r: PricedRoute): Record<string, unknown> | null {
  const mapped = r.vendor_input_schema ? listedRequest(r.vendor_input_schema, r.type, r.vendor_model_id) : null
  return mapped && 'body' in mapped ? mapped.body : null
}

/**
 * Record each route's current vendor cost (one history row per change) for the exact request its
 * list price is for, keyed like that price, so the sale label's was/now match the list price.
 */
export async function priceRoutes(rows: PricedRoute[], out: Tally): Promise<void> {
  const tally = (r: 'unchanged' | 'new' | 'changed') => {
    if (r === 'new') out.added += 1
    if (r === 'changed') out.changed += 1
  }
  const byVendor: Record<MediaVendor, (rows: PricedRoute[]) => Promise<void>> = {
    fal: async (fal) => {
      const dims = await Promise.all(fal.map((r) => falTierDims(r.vendor_model_id)))
      const items = fal.flatMap((r, j) => {
        const body = listedBody(r)
        if (!body) return []
        return tierInputs(dims[j]!).map((tier) => {
          const input = { ...body, ...tier }
          return { path: r.vendor_model_id, tierKey: tierKeyFor(input), input }
        })
      })
      out.falItems += items.length
      for (let i = 0; i < items.length; i += BATCH) {
        const batch = items.slice(i, i + BATCH)
        const estimates = await vendors.fal.estimateCost(batch.map((b) => ({ model: b.path, args: b.input })))
        for (const [j, est] of estimates.entries()) {
          if (!est) continue
          out.falPriced += 1
          tally(await recordCost('fal', batch[j]!.path, batch[j]!.tierKey, est))
        }
      }
    },
    higgsfield: async (hf) => {
      if (!higgsfieldConfigured()) return
      for (const r of hf) {
        const body = listedBody(r)
        const est = body ? await liveRouteCost('higgsfield', r.vendor_model_id, body) : null
        if (!body || !est) continue
        out.hfPriced += 1
        tally(await recordCost('higgsfield', r.vendor_model_id, tierKeyFor(body), { ...est, percentDiscount: 0 }))
      }
    },
  }
  for (const [v, price] of Object.entries(byVendor)) await price(rows.filter((r) => r.vendor === v))
}

export async function runMediaPriceSync(nowMs = Date.now()): Promise<PriceSyncResult> {
  const lease = await claimMediaSyncLease(5 * 60_000, sql, PRICE_SYNC_LEASE_ID)
  if (!lease) return { claimed: false }
  const started = Date.now()
  const cp = (lease.cursor_checkpoint ?? {}) as { cursor?: number; lastRunAt?: string }
  const lastRunAt = new Date(Date.parse(cp.lastRunAt ?? '') || 0)
  const out = { claimed: true, falItems: 0, falPriced: 0, hfPriced: 0, changed: 0, added: 0, cutShort: false }
  try {
    const routes = await sql<PricedRoute[]>`
      select r.vendor, r.vendor_model_id, m.type, r.vendor_input_schema
        from public.media_model_routes r
        join public.media_models m on m.id = r.model_id
       where r.available
       order by r.vendor, r.vendor_model_id
    `

    const saleEnded = await sql<{ vendor: string; model_path: string }[]>`
      select distinct vendor, model_path from public.media_vendor_cost_history
       where vendor = 'higgsfield' and vendor_sale_ends_at is not null
         and vendor_sale_ends_at + interval '5 minutes' <= now()
         and vendor_sale_ends_at + interval '5 minutes' > ${lastRunAt}
    `
    const ended = new Set(saleEnded.map((r) => `${r.vendor}|${r.model_path}`))
    await priceRoutes(routes.filter((r) => ended.has(`${r.vendor}|${r.vendor_model_id}`)), out)

    // ponytail: one cursor walks every route (~120 Fal or ~60 HF routes per 50 s run), so a full
    // refresh takes several runs; split the cursor per vendor if Fal needs a faster cycle.
    const total = routes.length
    let cursor = total ? (cp.cursor ?? 0) % total : 0
    let done = 0
    while (done < total && Date.now() - started < DEADLINE_MS) {
      const chunk = Array.from({ length: Math.min(10, total - done) }, (_, k) => routes[(cursor + k) % total]!)
      await priceRoutes(chunk, out)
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
