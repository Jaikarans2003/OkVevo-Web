/**
 * Incremental media catalog sync (B2).
 * Lease-locked; Fal commercial image/video via /v1/models + live pricing.
 * Higgsfield rows from higgsfield-map.json (type = real output) + /estimate
 * reference job; a description-only estimate falls back to the sheet cost.
 * Fail-closed: active only if resolve_media_price prices it (live, else stored cost).
 */
import { falServerKey } from '@/lib/fal/client'
import { sql } from '@/lib/db/client'
import {
  DEFAULT_MAX_MODELS,
  DEFAULT_NEW_RELEASE_DAYS,
  isNewRelease,
  matchMaker,
  proposeAdditions,
  selectCatalog,
  type CatalogCandidate,
} from '@/lib/fal/catalogPolicy'
import {
  briaRoute,
  briaTool,
  classifyOutput,
  readFalInputSchema,
  readFalRequired,
} from '@/lib/fal/catalogEligibility'

import {
  claimMediaSyncLease,
  extendMediaSyncLease,
  releaseMediaSyncLease,
  saveMediaSyncCheckpoint,
  type SyncLeaseRow,
} from './syncLease'
import type { FalDiscoveredEndpoint } from './falDiscover'
import { higgsfieldConfigured } from './higgsfieldClient'
import { higgsfieldRouteSchema, type HiggsfieldMapEntry } from './higgsfieldMap'
import { checkEverySetting, listedRequest, type RouteSchema } from './canonical'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'
import { liveRouteCost, REFERENCE_SECONDS, resolveMediaPrice, tierKeyFor, type RoutePrice } from './mediaPrice'
import { isClipPriced } from './sourceClip'
import {
  canonicalModelIdFromFalEndpoint,
  stripMediaVendorNames,
} from './vendorNames'
import { vendors } from './vendors'

/** Endpoints priced per cron claim (App Hosting ~60s budget + 429 backoff). */
export const FAL_SYNC_CHUNK = Number(process.env.FAL_SYNC_CHUNK_OVERRIDE || 40) || 40

export type CatalogSyncResult = {
  claimed: boolean
  upserted: number
  hidden: number
  skipped?: string
  error?: string
  phase?: string
  falIndex?: number
  falTotal?: number
  done?: boolean
}

type SyncCheckpoint = {
  phase: 'fal' | 'hf' | 'done'
  i: number
  /** Curated Fal endpoints for this pass. */
  endpoints?: FalDiscoveredEndpoint[]
}

function parseCheckpoint(raw: unknown): SyncCheckpoint {
  // Tolerate legacy double-encoded string checkpoints from early sync runs.
  let value: unknown = raw
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      value = {}
    }
  }
  const o = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const phase = o.phase === 'hf' || o.phase === 'done' || o.phase === 'fal' ? o.phase : 'fal'
  const i = Number.isFinite(Number(o.i)) ? Math.max(0, Math.floor(Number(o.i))) : 0
  const endpoints = Array.isArray(o.endpoints)
    ? (o.endpoints as SyncCheckpoint['endpoints'])
    : undefined
  return { phase, i, endpoints }
}

function inferModes(endpoint: string, type: 'image' | 'video'): string[] {
  const e = endpoint.toLowerCase()
  if (e.includes('image-to-video')) return ['image_to_video']
  if (e.includes('text-to-video')) return ['text_to_video']
  if (e.includes('video-to-video')) return ['video_to_video']
  if (e.includes('audio-to-video')) return ['audio_to_video']
  if (e.includes('/edit') || e.includes('image-to-image')) return ['edit']
  return [type === 'video' ? 'text_to_video' : 'text_to_image']
}

/** List-price snapshot on the route row: the price at the model's default settings (display only; quotes re-price). */
function routePricingJson(price: RoutePrice, settings: Record<string, unknown>, listUsd: number) {
  return {
    currency: 'USD',
    fetched_at: new Date().toISOString(),
    cost_source: price.costSource,
    reference_cost_usd: price.vendorCostUsd,
    reference_list_cost_usd: listUsd,
    reference_price_credits: price.priceCredits,
    tier_key: price.tierKey,
    settings,
  }
}

async function loadCatalogPolicy(): Promise<{ newReleaseDays: number; maxModels: number; makers: string[] }> {
  const rows = await sql<{ makers: string[]; new_release_days: number; max_models: number }[]>`
    select makers, new_release_days, max_models
    from public.media_catalog_policy
    where id = 'default'
  `
  const row = rows[0]
  if (!row) {
    return { newReleaseDays: DEFAULT_NEW_RELEASE_DAYS, maxModels: DEFAULT_MAX_MODELS, makers: [] }
  }
  return {
    makers: row.makers ?? [],
    newReleaseDays: row.new_release_days || DEFAULT_NEW_RELEASE_DAYS,
    maxModels: row.max_models || DEFAULT_MAX_MODELS,
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** Shared models (e.g. also on Higgsfield) stay active while another route is available. */
function otherRouteAvailable(endpoint: string) {
  return sql`
    select 1 from public.media_model_routes r
     where r.model_id = media_models.id and r.available and r.vendor_model_id <> ${endpoint}
  `
}

/**
 * Every-setting check, run with this hourly sync. A failing route is hidden with one admin
 * alert (when it goes hidden); a stored schema that passed is kept over a new one that fails.
 */
async function checkedSchema(
  vendor: 'fal' | 'higgsfield',
  path: string,
  type: 'image' | 'video',
  fresh: RouteSchema | null
): Promise<{ schema: RouteSchema | null; hiddenReason: string | null }> {
  const [row] = await sql<{ vendor_input_schema: RouteSchema | null; available: boolean }[]>`
    select vendor_input_schema, available from public.media_model_routes
     where vendor = ${vendor} and vendor_model_id = ${path}
  `
  const stored = row?.vendor_input_schema
  const prev = stored && (stored.json_schema || Object.keys(stored.fields ?? {}).length) ? stored : null
  const schema = fresh ?? prev
  if (!schema) return { schema: null, hiddenReason: 'needs_schema' }
  const failures = checkEverySetting(schema, type)
  if (failures.length === 0) return { schema, hiddenReason: null }
  const nowMs = Date.now()
  const alert = (text: string) =>
    sendOpsAlert(
      { severity: 'HIGH', condition: 'media-settings-check', id: `${vendor}:${path}`, text },
      { nowMs, store: alertStore(sql) }
    )
  if (prev && schema !== prev && checkEverySetting(prev, type).length === 0) {
    await alert(`media settings check: kept the last good schema for ${path}; the new one fails ${failures.join('; ')}`)
    return { schema: prev, hiddenReason: null }
  }
  if (row?.available !== false) await alert(`media settings check: hid ${path}: ${failures.join('; ')}`)
  return { schema, hiddenReason: 'settings_check' }
}

/** List price: the live estimate (or approved manual price) at the route's own default settings. */
async function defaultPrice(
  vendor: 'fal' | 'higgsfield',
  path: string,
  type: 'image' | 'video',
  schema: RouteSchema
): Promise<{ price: RoutePrice; listUsd: number; settings: Record<string, unknown> } | null> {
  const mapped = listedRequest(schema, type)
  if (!('body' in mapped)) return null
  // Clip-priced routes list the price of a 5 s source clip; the quote measures the real one.
  const clipSeconds = isClipPriced(vendor, schema) ? REFERENCE_SECONDS : undefined
  const live = await liveRouteCost(vendor, path, mapped.body)
  const price = await resolveMediaPrice({
    vendor,
    vendorModelId: path,
    tierKey: tierKeyFor(mapped.body),
    live,
    body: mapped.body,
    clipSeconds,
  })
  const settings = Object.fromEntries(
    Object.entries(mapped.settings).filter(([k]) => k !== 'prompt' && !/(_image|_refs)$/.test(k))
  )
  if (!price) return null
  const listUsd = price.costSource === 'live' && live ? live.listUsd : price.vendorCostUsd
  return { price, listUsd, settings: clipSeconds ? { ...settings, duration: clipSeconds } : settings }
}

/** Route pricing JSON for the list price, or null when the route has no price at its defaults. */
export async function listedPricing(vendor: 'fal' | 'higgsfield', path: string, type: 'image' | 'video', schema: RouteSchema) {
  const listed = await defaultPrice(vendor, path, type, schema)
  return listed ? routePricingJson(listed.price, listed.settings, listed.listUsd) : null
}

/** The route's stored live list price (it carries settings) while the route is available; else null. */
export async function lastGoodPricing(vendor: 'fal' | 'higgsfield', path: string): Promise<Record<string, unknown> | null> {
  const [row] = await sql<{ pricing: Record<string, unknown> }[]>`
    select pricing from public.media_model_routes
     where vendor = ${vendor} and vendor_model_id = ${path} and available and pricing ? 'settings'
  `
  return row?.pricing ?? null
}

async function upsertFalEndpoint(
  endpoint: string,
  discovered?: Pick<FalDiscoveredEndpoint, 'type' | 'displayName' | 'description' | 'modes'>
): Promise<'active' | 'hidden'> {
  const modelId = canonicalModelIdFromFalEndpoint(endpoint)
  const typeResolved: 'image' | 'video' =
    discovered?.type ??
    (/video|veo|pixverse|kling|seedance|ltx|wan-|minimax\/h/i.test(endpoint) ? 'video' : 'image')
  const display =
    discovered?.displayName?.trim() || modelId.replace(/-/g, ' ')
  const description = stripMediaVendorNames(discovered?.description ?? '')
  const modes = discovered?.modes?.length ? discovered.modes : inferModes(endpoint, typeResolved)
  const checked = await checkedSchema('fal', endpoint, typeResolved, await readFalInputSchema(endpoint))
  const schema = checked.hiddenReason ? null : checked.schema
  const listed = schema ? await listedPricing('fal', endpoint, typeResolved, schema) : null
  // A failed estimate here is one sync, not "never prices live": keep the last live list price.
  const pricingJson = listed ?? (schema ? await lastGoodPricing('fal', endpoint) : null)
  const available = Boolean(pricingJson)
  const status = available ? 'active' : 'hidden'
  const hiddenReason = available ? null : checked.hiddenReason ?? 'needs_price'

  await sql`
    insert into public.media_models (
      id, display_name, description, type, kind, modes, status, hidden_reason, updated_at
    ) values (
      ${modelId},
      ${display},
      ${description},
      ${typeResolved},
      ${'model'},
      ${modes},
      ${status},
      ${hiddenReason},
      now()
    )
    on conflict (id) do update set
      display_name = excluded.display_name,
      description = excluded.description,
      type = excluded.type,
      modes = excluded.modes,
      status = case
        when excluded.status = 'active' or exists (${otherRouteAvailable(endpoint)}) then 'active'
        else 'hidden'
      end,
      hidden_reason = case
        when excluded.status = 'active' or exists (${otherRouteAvailable(endpoint)}) then null
        else excluded.hidden_reason
      end,
      updated_at = now()
  `

  const inputSchema = checked.schema

  await sql`
    insert into public.media_model_routes (
      model_id, vendor, vendor_model_id, pricing, vendor_input_schema, available, last_checked_at, last_error, updated_at
    ) values (
      ${modelId},
      ${'fal'},
      ${endpoint},
      ${pricingJson ? sql.json(pricingJson as never) : null},
      ${sql.json((inputSchema ?? {}) as never)},
      ${available},
      now(),
      ${available ? null : hiddenReason},
      now()
    )
    on conflict (vendor, vendor_model_id) do update set
      model_id = excluded.model_id,
      pricing = excluded.pricing,
      vendor_input_schema = case
        when excluded.vendor_input_schema = '{}'::jsonb then media_model_routes.vendor_input_schema
        else excluded.vendor_input_schema
      end,
      available = excluded.available,
      last_checked_at = now(),
      last_error = excluded.last_error,
      updated_at = now()
  `

  return status
}

async function upsertHiggsfieldEntry(entry: HiggsfieldMapEntry): Promise<'active' | 'hidden'> {
  const modelId = entry.mcp_id
  const path = entry.rest_model_path
  const checked =
    path && !entry.hidden_reason ? await checkedSchema('higgsfield', path, entry.type, higgsfieldRouteSchema(entry)) : null
  const schema = checked?.hiddenReason ? null : checked?.schema
  const listed = path && schema ? await listedPricing('higgsfield', path, entry.type, schema) : null
  const pricingJson = listed ?? (path && schema ? await lastGoodPricing('higgsfield', path) : null)
  const available = Boolean(pricingJson)
  const hiddenReason = available ? null : entry.hidden_reason ? 'vendor_rejects' : checked?.hiddenReason ?? 'needs_price'

  await sql`
    insert into public.media_models (
      id, display_name, description, type, kind, modes, status, hidden_reason, updated_at
    ) values (
      ${modelId},
      ${stripMediaVendorNames(entry.display_name)},
      ${''},
      ${entry.type},
      ${entry.kind},
      ${entry.modes},
      ${available ? 'active' : 'hidden'},
      ${hiddenReason},
      now()
    )
    on conflict (id) do update set
      display_name = case
        when exists (
          select 1 from public.media_model_routes r where r.model_id = media_models.id and r.vendor = 'fal'
        ) then media_models.display_name
        else excluded.display_name
      end,
      type = excluded.type,
      kind = excluded.kind,
      modes = case
        when exists (
          select 1 from public.media_model_routes r where r.model_id = media_models.id and r.vendor = 'fal'
        ) then array(select distinct unnest(media_models.modes || excluded.modes))
        else excluded.modes
      end,
      updated_at = now()
  `

  if (path) {
    await sql`
      insert into public.media_model_routes (
        model_id, vendor, vendor_model_id, pricing, vendor_input_schema, available, last_checked_at, last_error, updated_at
      ) values (
        ${modelId},
        ${'higgsfield'},
        ${path},
        ${pricingJson ? sql.json(pricingJson as never) : null},
        ${sql.json((checked?.schema ?? higgsfieldRouteSchema(entry) ?? {}) as never)},
        ${available},
        now(),
        ${hiddenReason},
        now()
      )
      on conflict (vendor, vendor_model_id) do update set
        model_id = excluded.model_id,
        pricing = excluded.pricing,
        vendor_input_schema = excluded.vendor_input_schema,
        available = excluded.available,
        last_checked_at = now(),
        last_error = excluded.last_error,
        updated_at = now()
    `
  }

  // Shared models carry a Fal route too: active while any route is available.
  const [row] = await sql<{ status: 'active' | 'hidden' }[]>`
    update public.media_models m
       set status = case when exists (
             select 1 from public.media_model_routes r where r.model_id = m.id and r.available
           ) then 'active' else 'hidden' end,
           hidden_reason = case when exists (
             select 1 from public.media_model_routes r where r.model_id = m.id and r.available
           ) then null else ${hiddenReason} end,
           updated_at = now()
     where m.id = ${modelId}
    returning m.status
  `
  return row?.status ?? 'hidden'
}

/** Higgsfield routes no longer in the bundled map stop routing (e.g. renamed ids). */
async function retireUnmappedHiggsfield(paths: string[]): Promise<void> {
  await sql`
    update public.media_model_routes
       set available = false, last_error = 'not_in_map', updated_at = now()
     where vendor = 'higgsfield' and not (vendor_model_id = any(${paths}))
  `
  await sql`
    update public.media_models m
       set status = 'hidden', hidden_reason = 'not_in_map', updated_at = now()
     where m.status = 'active'
       and exists (select 1 from public.media_model_routes r where r.model_id = m.id and r.vendor = 'higgsfield')
       and not exists (select 1 from public.media_model_routes r where r.model_id = m.id and r.available)
  `
}

async function upsertHiddenFal(
  ep: Pick<FalDiscoveredEndpoint, 'endpointId' | 'type' | 'displayName' | 'description'>,
  reason: string,
  modes: string[]
): Promise<void> {
  const modelId = canonicalModelIdFromFalEndpoint(ep.endpointId)
  const display = ep.displayName?.trim() || modelId.replace(/-/g, ' ')
  const description = stripMediaVendorNames(ep.description ?? '')
  await sql`
    insert into public.media_models (
      id, display_name, description, type, kind, modes, status, hidden_reason, updated_at
    ) values (
      ${modelId},
      ${display},
      ${description},
      ${ep.type},
      ${'model'},
      ${modes},
      ${'hidden'},
      ${reason},
      now()
    )
    on conflict (id) do update set
      display_name = excluded.display_name,
      description = excluded.description,
      type = excluded.type,
      modes = excluded.modes,
      status = 'hidden',
      hidden_reason = excluded.hidden_reason,
      updated_at = now()
  `
  await sql`
    insert into public.media_model_routes (
      model_id, vendor, vendor_model_id, pricing, available, last_checked_at, last_error, updated_at
    ) values (
      ${modelId},
      ${'fal'},
      ${ep.endpointId},
      ${null},
      ${false},
      now(),
      ${reason},
      now()
    )
    on conflict (vendor, vendor_model_id) do update set
      model_id = excluded.model_id,
      pricing = null,
      available = false,
      last_checked_at = now(),
      last_error = excluded.last_error,
      updated_at = now()
  `
}

/** Hide a row that already exists. Does not insert audio or text models. */
async function hideExistingFal(endpoint: string, reason: string): Promise<void> {
  await sql`
    update public.media_models m
       set status = 'hidden', hidden_reason = ${reason}, updated_at = now()
     where m.id in (
       select r.model_id from public.media_model_routes r
        where r.vendor = 'fal' and r.vendor_model_id = ${endpoint}
     )
  `
  await sql`
    update public.media_model_routes
       set available = false, last_error = ${reason}, updated_at = now()
     where vendor = 'fal' and vendor_model_id = ${endpoint}
  `
}

/**
 * Fal backups for Higgsfield models (same model, version, tier and mode; Fal prices them per
 * request). Fal groups them with other Kling endpoints, so selectCatalog would drop them as superseded.
 */
export const ALWAYS_KEEP_FAL_ENDPOINTS = [
  'fal-ai/kling-video/v2.5-turbo/pro/image-to-video',
  'fal-ai/kling-video/v2.5-turbo/pro/text-to-video',
  'fal-ai/kling-video/v2.6/pro/image-to-video',
  'fal-ai/kling-video/v2.6/pro/text-to-video',
]

async function sheetPricedFalEndpoints(): Promise<Set<string>> {
  const rows = await sql<{ model_path: string }[]>`
    select distinct model_path from public.media_vendor_cost_overrides
     where vendor = 'fal' and valid_from <= now() and (valid_to is null or valid_to > now())
  `
  return new Set(rows.map((r) => r.model_path))
}

/** Re-price routes hidden only because quantity.ts rejected the unit. */
export async function recheckUnmeterableFalRoutes(): Promise<{ active: number; hidden: number }> {
  const rows = await sql<{ vendor_model_id: string }[]>`
    select vendor_model_id
    from public.media_model_routes
    where vendor = 'fal' and last_error = 'unit_not_meterable'
  `
  let active = 0
  let hidden = 0
  for (const row of rows) {
    const status = await upsertFalEndpoint(row.vendor_model_id)
    if (status === 'active') active += 1
    else hidden += 1
    await sleep(150)
  }
  return { active, hidden }
}

export async function runMediaCatalogSync(): Promise<CatalogSyncResult> {
  const lease = await claimMediaSyncLease()
  if (!lease) {
    return { claimed: false, upserted: 0, hidden: 0, skipped: 'lease_held' }
  }

  try {
    if (!falServerKey() && !higgsfieldConfigured()) {
      return { claimed: true, upserted: 0, hidden: 0, skipped: 'no_vendor_keys' }
    }

    let cp = parseCheckpoint(lease.cursor_checkpoint)
    // Fresh pass after a completed run.
    if (cp.phase === 'done') cp = { phase: 'fal', i: 0 }

    let upserted = 0
    let hidden = 0

    if (cp.phase === 'fal' && falServerKey()) {
      let endpoints = cp.endpoints
      const curated =
        endpoints && endpoints.length > 0 && endpoints.length <= DEFAULT_MAX_MODELS
      if (!curated) {
        const policy = await loadCatalogPolicy()
        const discovered = await vendors.fal.listModels()
        const makerSet = new Set(policy.makers)
        const makerSignals = (ep: {
          endpointId: string
          displayName: string
          groupLabel: string | null
          tags: string[]
        }) =>
          matchMaker({
            endpointId: ep.endpointId,
            displayName: ep.displayName,
            groupLabel: ep.groupLabel ?? undefined,
            tags: ep.tags,
          })
        const inPolicy = (ep: {
          endpointId: string
          displayName: string
          groupLabel: string | null
          tags: string[]
          releasedAt: string | null
        }) => {
          const maker = makerSignals(ep)
          const listed = Boolean(maker && (makerSet.size === 0 || makerSet.has(maker)))
          return listed || isNewRelease(ep.releasedAt, policy.newReleaseDays)
        }
        const included: FalDiscoveredEndpoint[] = []
        const outside: FalDiscoveredEndpoint[] = []
        const excluded: Array<{ endpointId: string; reason: string; category: string }> = []
        for (const ep of discovered.visual) {
          if (ep.licenseType && ep.licenseType !== 'commercial') continue
          const gate = ep.category
            ? classifyOutput(ep.endpointId, ep.category)
            : { action: 'price' as const, type: ep.type }
          if (gate.action === 'hide') {
            if (!inPolicy(ep)) continue
            excluded.push({ endpointId: ep.endpointId, reason: gate.reason, category: ep.category })
            if (gate.type) {
              await upsertHiddenFal(ep, gate.reason, inferModes(ep.endpointId, gate.type))
              hidden += 1
            } else {
              await hideExistingFal(ep.endpointId, gate.reason)
            }
            continue
          }
          if (inPolicy(ep)) included.push(ep)
          else outside.push(ep)
        }
        for (const ep of discovered.other) {
          if (!inPolicy(ep)) continue
          const gate = classifyOutput(ep.endpointId, ep.category)
          const reason = gate.action === 'hide' ? gate.reason : 'unsupported_output_type'
          excluded.push({ endpointId: ep.endpointId, reason, category: ep.category })
          await hideExistingFal(ep.endpointId, reason)
        }
        const candidates: CatalogCandidate[] = included.map((ep) => ({
          endpointId: ep.endpointId,
          displayName: ep.displayName,
          maker: makerSignals(ep),
          releasedAt: ep.releasedAt,
          groupKey: ep.groupKey,
          deprecated: ep.deprecated,
          highlighted: ep.highlighted,
          category: ep.category,
        }))
        const pick = selectCatalog(candidates, policy.maxModels)
        // Sheet-priced endpoints are distinct models Karan priced: never superseded, capped or out of policy.
        const sheetPriced = await sheetPricedFalEndpoints()
        const always = new Set([...sheetPriced, ...ALWAYS_KEEP_FAL_ENDPOINTS])
        const keep = new Set([...pick.kept.map((k) => k.endpointId), ...always])
        pick.dropped = pick.dropped.filter((d) => !always.has(d.endpointId))
        const kept = [...included, ...outside].filter((ep) => keep.has(ep.endpointId))
        const priced: FalDiscoveredEndpoint[] = []
        for (const ep of kept) {
          if (!briaTool(ep.endpointId)) {
            priced.push(ep)
            continue
          }
          const required = await readFalRequired(ep.endpointId)
          const decision = briaRoute(ep.endpointId, ep.category, required)
          if (!decision || decision.activate) {
            priced.push(decision?.activate ? { ...ep, type: decision.type, modes: decision.modes } : ep)
          } else {
            excluded.push({
              endpointId: ep.endpointId,
              reason: decision.reason,
              category: ep.category,
            })
            await upsertHiddenFal(
              { ...ep, type: ep.type },
              decision.reason,
              inferModes(ep.endpointId, ep.type)
            )
            hidden += 1
          }
          await sleep(80)
        }
        endpoints = priced
        const proposed = proposeAdditions(
          outside.map((ep) => ({
            endpointId: ep.endpointId,
            displayName: ep.displayName,
            maker: null,
            releasedAt: ep.releasedAt,
            groupKey: ep.groupKey,
            deprecated: ep.deprecated,
            highlighted: ep.highlighted,
            category: ep.category,
          }))
        )
        await sql`
          update public.media_catalog_policy
             set last_report = ${sql.json({
               dropped: pick.dropped,
               proposed,
               excluded,
               included: endpoints.length,
               at: new Date().toISOString(),
             })},
                 updated_at = now()
           where id = 'default'
        `
        await saveMediaSyncCheckpoint({ phase: 'fal', i: 0, endpoints })
        await extendMediaSyncLease()
        cp = { phase: 'fal', i: 0, endpoints }
      }
      if (!endpoints) throw new Error('fal checkpoint has no endpoints')
      const start = cp.i
      const end = Math.min(endpoints.length, start + FAL_SYNC_CHUNK)
      for (let i = start; i < end; i++) {
        if (i > start && (i - start) % 10 === 0) await extendMediaSyncLease()
        const ep = endpoints[i]!
        const status = await upsertFalEndpoint(ep.endpointId, ep)
        if (status === 'active') upserted += 1
        else hidden += 1
        // Soft pacing between pricing calls (429 backoff still in client).
        await sleep(120 + Math.floor(Math.random() * 80))
      }
      if (end < endpoints.length) {
        await saveMediaSyncCheckpoint({ phase: 'fal', i: end, endpoints })
        return {
          claimed: true,
          upserted,
          hidden,
          phase: 'fal',
          falIndex: end,
          falTotal: endpoints.length,
          done: false,
        }
      }
      const keptIds = (endpoints ?? []).map((ep) => ep.endpointId)
      if (keptIds.length > 0) {
        await sql`
          update public.media_models m
             set status = 'hidden', hidden_reason = 'cap', updated_at = now()
           where m.id in (
               select r.model_id from public.media_model_routes r
               where r.vendor = 'fal'
                 and not (r.vendor_model_id = any(${keptIds}))
             )
             and (
               m.status = 'active'
               or m.hidden_reason in (
                 'needs_price', 'price_mismatch', 'unit_not_meterable', 'no_live_pricing'
               )
             )
        `
      }
      cp = { phase: 'hf', i: 0 }
      await saveMediaSyncCheckpoint(cp)
    }

    if (cp.phase === 'hf') {
      const hf = await vendors.higgsfield.listModels()
      await saveMediaSyncCheckpoint({ phase: 'hf', pending: hf.length, i: 0 })
      if (higgsfieldConfigured()) {
        for (let i = 0; i < hf.length; i++) {
          if (i > 0 && i % 5 === 0) await extendMediaSyncLease()
          const status = await upsertHiggsfieldEntry(hf[i]!)
          if (status === 'active') upserted += 1
          else hidden += 1
        }
        await retireUnmappedHiggsfield(hf.flatMap((e) => (e.rest_model_path ? [e.rest_model_path] : [])))
      }
      await saveMediaSyncCheckpoint({ phase: 'done', i: 0 })
      return {
        claimed: true,
        upserted,
        hidden,
        phase: 'done',
        done: true,
      }
    }

    if (upserted === 0 && hidden === 0) {
      console.error('media-catalog-sync: 0 models touched')
    }

    await saveMediaSyncCheckpoint({ phase: 'done', i: 0 })
    return { claimed: true, upserted, hidden, phase: 'done', done: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('media-catalog-sync failed', message)
    return { claimed: true, upserted: 0, hidden: 0, error: message }
  } finally {
    try {
      await releaseMediaSyncLease()
    } catch (err) {
      console.error(
        'media-catalog-sync lease release failed',
        err instanceof Error ? err.message : String(err)
      )
    }
  }
}

/** Exported for tests — lease row shape used when resuming. */
export type { SyncLeaseRow }
