/**
 * Incremental media catalog sync (B2).
 * Lease-locked; Fal commercial image/video via /v1/models + live pricing.
 * Higgsfield rows from higgsfield-map.json + /estimate.
 * Fail-closed: active only if priced + unit meterable via quantity.ts.
 */
import { estimateFalRequest, estimateHistoricalCost, falServerKey, getEndpointPricing } from '@/lib/fal/client'
import { sql } from '@/lib/db/client'
import { quantity } from '@/lib/fal/quantity'
import {
  priceMismatch,
  referenceArgs,
  resolveRoutePrice,
  unitIsUnambiguous,
  type ManualPrice,
} from '@/lib/fal/priceSource'
import {
  DEFAULT_MAX_MODELS,
  DEFAULT_NEW_RELEASE_DAYS,
  isNewRelease,
  matchMaker,
  proposeAdditions,
  selectCatalog,
  type CatalogCandidate,
} from '@/lib/fal/catalogPolicy'
import { briaRoute, briaTool, classifyOutput, readFalRequired } from '@/lib/fal/catalogEligibility'

import {
  claimMediaSyncLease,
  extendMediaSyncLease,
  releaseMediaSyncLease,
  saveMediaSyncCheckpoint,
  type SyncLeaseRow,
} from './syncLease'
import { BOOTSTRAP_FAL_ENDPOINTS } from './bootstrapFalEndpoints'
import {
  listFalCommercialCatalog,
  type FalDiscoveredEndpoint,
  type FalOtherEndpoint,
} from './falDiscover'
import { estimateHiggsfield, higgsfieldConfigured } from './higgsfieldClient'
import {
  canonicalModelIdFromFalEndpoint,
  stripMediaVendorNames,
} from './vendorNames'
import higgsfieldMapJson from './higgsfield-map.json'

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

type HiggsfieldMapEntry = {
  mcp_id: string
  rest_model_path: string | null
  kind: 'model' | 'workflow'
  verified_at?: string
}

type SyncCheckpoint = {
  phase: 'fal' | 'hf' | 'done'
  i: number
  /** Curated Fal endpoints for this pass. */
  endpoints?: FalDiscoveredEndpoint[]
}

function loadHiggsfieldMap(): HiggsfieldMapEntry[] {
  return Array.isArray(higgsfieldMapJson)
    ? (higgsfieldMapJson as HiggsfieldMapEntry[])
    : []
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

async function loadManualPrice(modelId: string): Promise<ManualPrice | null> {
  const rows = await sql<{ patch: unknown }[]>`
    select patch from public.media_model_overrides where model_id = ${modelId}
  `
  const patch = rows[0]?.patch
  const raw =
    patch && typeof patch === 'object' && 'price_override' in patch
      ? (patch as { price_override?: ManualPrice }).price_override
      : null
  if (!raw || !(raw.unitPrice > 0) || !raw.unit) return null
  return raw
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
  const args = referenceArgs(typeResolved)
  const [estimateUsd, pricing, historicalUsd, manual] = await Promise.all([
    estimateFalRequest(endpoint, args),
    getEndpointPricing(endpoint),
    estimateHistoricalCost(endpoint, 1),
    loadManualPrice(modelId),
  ])
  let qty: number | null = null
  if (pricing && unitIsUnambiguous(pricing.unit)) {
    try {
      qty = quantity({ unit: pricing.unit, endpoint, args })
    } catch {
      qty = null
    }
  }
  const resolved = resolveRoutePrice({
    estimateUsd,
    unit: pricing?.unit,
    unitPrice: pricing?.unitPrice,
    quantity: qty,
    historicalUsd,
    manual,
  })
  const mismatch = Boolean(
    resolved && historicalUsd && historicalUsd > 0 && priceMismatch(resolved.usd, historicalUsd)
  )
  const available = Boolean(resolved) && !mismatch
  const status = available ? 'active' : 'hidden'
  const hiddenReason = available
    ? null
    : mismatch
      ? 'price_mismatch'
      : 'needs_price'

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
      status = excluded.status,
      hidden_reason = excluded.hidden_reason,
      updated_at = now()
  `

  const pricingJson = resolved
    ? {
        unit: resolved.unit,
        unit_price: pricing?.unitPrice ?? resolved.usd,
        currency: 'USD',
        fetched_at: new Date().toISOString(),
        price_source: resolved.source,
        certainty: resolved.certainty,
        reference_usd: resolved.usd,
        historical_usd: historicalUsd,
      }
    : pricing
      ? {
          unit: pricing.unit,
          unit_price: pricing.unitPrice,
          currency: 'USD',
          fetched_at: new Date().toISOString(),
          historical_usd: historicalUsd,
        }
      : null

  await sql`
    insert into public.media_model_routes (
      model_id, vendor, vendor_model_id, pricing, available, last_checked_at, last_error, updated_at
    ) values (
      ${modelId},
      ${'fal'},
      ${endpoint},
      ${pricingJson ? sql.json(pricingJson) : null},
      ${available},
      now(),
      ${available ? null : hiddenReason},
      now()
    )
    on conflict (vendor, vendor_model_id) do update set
      model_id = excluded.model_id,
      pricing = excluded.pricing,
      available = excluded.available,
      last_checked_at = now(),
      last_error = excluded.last_error,
      updated_at = now()
  `

  return status
}

async function upsertHiggsfieldEntry(entry: HiggsfieldMapEntry): Promise<'active' | 'hidden'> {
  const modelId = entry.mcp_id
  const estimate = entry.rest_model_path
    ? await estimateHiggsfield(entry.rest_model_path)
    : null
  const available = Boolean(estimate && estimate.usd > 0)
  const status = available ? 'active' : 'hidden'
  const hiddenReason = available ? null : 'needs_price'

  await sql`
    insert into public.media_models (
      id, display_name, description, type, kind, modes, status, hidden_reason, updated_at
    ) values (
      ${modelId},
      ${modelId.replace(/-/g, ' ')},
      ${stripMediaVendorNames('')},
      ${'image'},
      ${entry.kind},
      ${['text_to_image']},
      ${status},
      ${hiddenReason},
      now()
    )
    on conflict (id) do update set
      kind = excluded.kind,
      status = excluded.status,
      hidden_reason = excluded.hidden_reason,
      updated_at = now()
  `

  const pricingJson = estimate
    ? {
        unit: 'request',
        unit_price: estimate.usd,
        currency: 'USD',
        fetched_at: new Date().toISOString(),
        price_source: 'estimate',
        certainty: 'exact',
        reference_usd: estimate.usd,
      }
    : null

  if (!entry.rest_model_path) {
    return status
  }

  await sql`
    insert into public.media_model_routes (
      model_id, vendor, vendor_model_id, pricing, available, last_checked_at, last_error, updated_at
    ) values (
      ${modelId},
      ${'higgsfield'},
      ${entry.rest_model_path},
      ${pricingJson ? sql.json(pricingJson) : null},
      ${available},
      now(),
      ${available ? null : hiddenReason},
      now()
    )
    on conflict (vendor, vendor_model_id) do update set
      model_id = excluded.model_id,
      pricing = excluded.pricing,
      available = excluded.available,
      last_checked_at = now(),
      last_error = excluded.last_error,
      updated_at = now()
  `

  return status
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

async function falEndpointList(): Promise<{
  visual: FalDiscoveredEndpoint[]
  other: FalOtherEndpoint[]
}> {
  const listed = await listFalCommercialCatalog()
  if (listed.visual.length > 0) return listed
  // Fallback seed if discovery fails (rate limit / key).
  return {
    visual: BOOTSTRAP_FAL_ENDPOINTS.map((endpointId) => ({
      endpointId,
      category: '',
      type: /video|veo|pixverse|kling|seedance|ltx/i.test(endpointId)
        ? ('video' as const)
        : ('image' as const),
      displayName: endpointId,
      description: '',
      releasedAt: null,
      groupKey: null,
      groupLabel: null,
      tags: [],
      highlighted: false,
      deprecated: false,
      licenseType: 'commercial',
    })),
    other: [],
  }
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
        const discovered = await falEndpointList()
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
        const keep = new Set(pick.kept.map((k) => k.endpointId))
        const kept = included.filter((ep) => keep.has(ep.endpointId))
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
      const hf = loadHiggsfieldMap()
      await saveMediaSyncCheckpoint({ phase: 'hf', pending: hf.length, i: 0 })
      if (higgsfieldConfigured()) {
        for (let i = 0; i < hf.length; i++) {
          if (i > 0 && i % 5 === 0) await extendMediaSyncLease()
          const status = await upsertHiggsfieldEntry(hf[i]!)
          if (status === 'active') upserted += 1
          else hidden += 1
        }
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
