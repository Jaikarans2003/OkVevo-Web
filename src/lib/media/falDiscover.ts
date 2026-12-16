/**
 * Paginated Fal platform discovery: active + inference + commercial,
 * image/video categories only (not training / 3d / audio-only / llm).
 */
import { falServerKey } from '@/lib/fal/client'

export const FAL_IMAGE_CATEGORIES = new Set([
  'text-to-image',
  'image-to-image',
])

export const FAL_VIDEO_CATEGORIES = new Set([
  'text-to-video',
  'image-to-video',
  'video-to-video',
  'audio-to-video',
])

export type FalDiscoveredEndpoint = {
  endpointId: string
  category: string
  type: 'image' | 'video'
  displayName: string
  description: string
  releasedAt: string | null
  groupKey: string | null
  groupLabel: string | null
  tags: string[]
  highlighted: boolean
  deprecated: boolean
  licenseType: string
  /** Bria tools mapped onto image_edit or video_to_video. */
  modes?: string[]
}

export type FalOtherEndpoint = Omit<FalDiscoveredEndpoint, 'type' | 'modes'>

type ModelsPage = {
  models?: Array<{
    endpoint_id?: string
    retires_at?: string | null
    replacement?: string | null
    metadata?: {
      category?: string
      display_name?: string
      description?: string
      status?: string
      kind?: string
      license_type?: string
      date?: string
      tags?: string[]
      highlighted?: boolean
      group?: { key?: string; label?: string }
    }
  }>
  next_cursor?: string | null
  has_more?: boolean
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function fetchModelsPage(cursor: string | null): Promise<ModelsPage> {
  const key = falServerKey()
  if (!key) return {}
  const params = new URLSearchParams({
    status: 'active',
    kind: 'inference',
    license_type: 'commercial',
    limit: '100',
  })
  if (cursor) params.set('cursor', cursor)

  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(`https://api.fal.ai/v1/models?${params}`, {
      headers: {
        Authorization: `Key ${key}`,
        Accept: 'application/json',
      },
      cache: 'no-store',
    })
    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after'))
      const wait =
        Number.isFinite(ra) && ra > 0
          ? ra * 1000
          : Math.min(30_000, 400 * 2 ** attempt + Math.random() * 250)
      await sleep(wait)
      continue
    }
    if (!res.ok) return {}
    return (await res.json()) as ModelsPage
  }
  return {}
}

function listedEndpoint(
  m: NonNullable<ModelsPage['models']>[number],
  endpointId: string,
  cat: string
): Omit<FalDiscoveredEndpoint, 'type' | 'modes'> {
  return {
    endpointId,
    category: cat,
    displayName: String(m.metadata?.display_name ?? endpointId),
    description: String(m.metadata?.description ?? ''),
    releasedAt: m.metadata?.date ?? null,
    groupKey: m.metadata?.group?.key ?? null,
    groupLabel: m.metadata?.group?.label ?? null,
    tags: Array.isArray(m.metadata?.tags) ? m.metadata.tags : [],
    highlighted: Boolean(m.metadata?.highlighted),
    deprecated: Boolean(m.retires_at || m.replacement),
    licenseType: String(m.metadata?.license_type ?? 'commercial'),
  }
}

/** Commercial inference: image/video, plus everything else so audio and text can be excluded. */
export async function listFalCommercialCatalog(): Promise<{
  visual: FalDiscoveredEndpoint[]
  other: FalOtherEndpoint[]
}> {
  const visual: FalDiscoveredEndpoint[] = []
  const other: FalOtherEndpoint[] = []
  let cursor: string | null = null
  for (let page = 0; page < 50; page++) {
    const body = await fetchModelsPage(cursor)
    const batch = body.models ?? []
    for (const m of batch) {
      const endpointId = String(m.endpoint_id ?? '').trim()
      const cat = String(m.metadata?.category ?? '')
        .trim()
        .toLowerCase()
      if (!endpointId || !cat) continue
      const row = listedEndpoint(m, endpointId, cat)
      if (FAL_IMAGE_CATEGORIES.has(cat)) visual.push({ ...row, type: 'image' })
      else if (FAL_VIDEO_CATEGORIES.has(cat)) visual.push({ ...row, type: 'video' })
      else other.push(row)
    }
    if (!body.has_more || !body.next_cursor) break
    cursor = body.next_cursor
    await sleep(150)
  }
  return { visual, other }
}

/** Image/video slice. Prefer listFalCommercialCatalog when exclusions matter. */
export async function listFalCommercialImageVideo(): Promise<FalDiscoveredEndpoint[]> {
  return (await listFalCommercialCatalog()).visual
}
