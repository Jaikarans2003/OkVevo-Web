/**
 * Incremental media catalog sync (B2).
 * Lease-locked; Fal commercial endpoints priced via live GET /models/pricing.
 * Higgsfield rows come from higgsfield-map.json + /estimate (later).
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { falServerKey, getEndpointPricing } from '@/lib/fal/client'
import { sql } from '@/lib/db/client'
import { quantity } from '@/lib/fal/quantity'

import {
  claimMediaSyncLease,
  extendMediaSyncLease,
  releaseMediaSyncLease,
  saveMediaSyncCheckpoint,
} from './syncLease'
import {
  canonicalModelIdFromFalEndpoint,
  stripMediaVendorNames,
} from './vendorNames'

export type CatalogSyncResult = {
  claimed: boolean
  upserted: number
  hidden: number
  skipped?: string
  error?: string
}

type HiggsfieldMapEntry = {
  mcp_id: string
  rest_model_path: string | null
  kind: 'model' | 'workflow'
  verified_at?: string
}

function loadHiggsfieldMap(): HiggsfieldMapEntry[] {
  const path = join(dirname(fileURLToPath(import.meta.url)), 'higgsfield-map.json')
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return Array.isArray(raw) ? (raw as HiggsfieldMapEntry[]) : []
  } catch {
    return []
  }
}

/** Bootstrap endpoint list until Fal paginated discovery lands. */
function bootstrapFalEndpoints(): string[] {
  // Temporary seed: former METERABLE_ENDPOINTS — sync writes live prices;
  // allowlist.ts is deleted once callers use media_model_routes.
  try {
    // Dynamic import path avoided — keep a minimal seed of image/video defaults.
    return [
      'fal-ai/flux-2/klein/9b',
      'fal-ai/flux-2/klein/9b/edit',
      'fal-ai/pixverse/v6/text-to-video',
      'fal-ai/pixverse/v6/image-to-video',
      'openai/gpt-image-2',
      'openai/gpt-image-2/edit',
      'fal-ai/nano-banana-pro',
      'fal-ai/veo3.1',
      'fal-ai/veo3.1/image-to-video',
    ]
  } catch {
    return []
  }
}

function inferType(endpoint: string): 'image' | 'video' {
  const e = endpoint.toLowerCase()
  if (e.includes('video') || e.includes('veo') || e.includes('pixverse') || e.includes('kling')) {
    return 'video'
  }
  return 'image'
}

function inferModes(endpoint: string): string[] {
  const e = endpoint.toLowerCase()
  const modes: string[] = []
  if (e.includes('image-to-video')) modes.push('image_to_video')
  else if (e.includes('text-to-video')) modes.push('text_to_video')
  else if (e.includes('/edit')) modes.push('edit')
  else modes.push(inferType(endpoint) === 'video' ? 'text_to_video' : 'text_to_image')
  return modes
}

function unitMeterable(unit: string | undefined): boolean {
  if (!unit) return false
  // quantity.ts must understand the unit — unknown → hide (fail-closed).
  try {
    const q = quantity({
      unit,
      endpoint: 'probe',
      args: { num_images: 1, duration: 5 },
    })
    return Number.isFinite(q) && q > 0
  } catch {
    return false
  }
}

async function upsertFalEndpoint(endpoint: string): Promise<'active' | 'hidden'> {
  const pricing = await getEndpointPricing(endpoint)
  const modelId = canonicalModelIdFromFalEndpoint(endpoint)
  const display = modelId.replace(/-/g, ' ')
  const type = inferType(endpoint)
  const modes = inferModes(endpoint)
  const available = Boolean(pricing && pricing.unitPrice > 0 && unitMeterable(pricing.unit))
  const status = available ? 'active' : 'hidden'
  const hiddenReason = available
    ? null
    : !pricing
      ? 'no_live_pricing'
      : 'unit_not_meterable'

  await sql`
    insert into public.media_models (
      id, display_name, description, type, kind, modes, status, hidden_reason, updated_at
    ) values (
      ${modelId},
      ${display},
      ${stripMediaVendorNames('')},
      ${type},
      ${'model'},
      ${modes},
      ${status},
      ${hiddenReason},
      now()
    )
    on conflict (id) do update set
      display_name = excluded.display_name,
      type = excluded.type,
      modes = excluded.modes,
      status = excluded.status,
      hidden_reason = excluded.hidden_reason,
      updated_at = now()
  `

  const pricingJson = pricing
    ? {
        unit: pricing.unit,
        unit_price: pricing.unitPrice,
        currency: 'USD',
        fetched_at: new Date().toISOString(),
      }
    : null

  await sql`
    insert into public.media_model_routes (
      model_id, vendor, vendor_model_id, pricing, available, last_checked_at, last_error, updated_at
    ) values (
      ${modelId},
      ${'fal'},
      ${endpoint},
      ${pricingJson ? JSON.stringify(pricingJson) : null}::jsonb,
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

export async function runMediaCatalogSync(): Promise<CatalogSyncResult> {
  const lease = await claimMediaSyncLease()
  if (!lease) {
    return { claimed: false, upserted: 0, hidden: 0, skipped: 'lease_held' }
  }

  try {
    if (!falServerKey()) {
      return { claimed: true, upserted: 0, hidden: 0, skipped: 'no_fal_key' }
    }

    const endpoints = bootstrapFalEndpoints()
    let upserted = 0
    let hidden = 0
    const cursor = { vendor: 'fal', i: 0 }

    for (let i = 0; i < endpoints.length; i++) {
      if (i > 0 && i % 10 === 0) {
        await extendMediaSyncLease()
        cursor.i = i
        await saveMediaSyncCheckpoint(cursor)
      }
      const status = await upsertFalEndpoint(endpoints[i]!)
      if (status === 'active') upserted += 1
      else hidden += 1
    }

    // Higgsfield: only map entries with rest_model_path (estimate later).
    const hf = loadHiggsfieldMap().filter((e) => e.rest_model_path)
    await saveMediaSyncCheckpoint({ vendor: 'higgsfield', pending: hf.length })

    if (upserted === 0 && hidden === 0) {
      console.error('media-catalog-sync: 0 models touched')
    }

    return { claimed: true, upserted, hidden }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('media-catalog-sync failed', message)
    return { claimed: true, upserted: 0, hidden: 0, error: message }
  } finally {
    await releaseMediaSyncLease()
  }
}
