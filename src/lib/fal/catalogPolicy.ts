/**
 * Curated media catalog (plan r5). Policy values live in media_catalog_policy;
 * these defaults match the seeded row.
 */

export const DEFAULT_MAKERS = [
  'OpenAI',
  'Google',
  'ByteDance',
  'Black Forest Labs',
  'Meta',
  'MiniMax',
  'Kling',
  'Alibaba',
  'Sync Labs',
  'LatentSync',
  'HeyGen',
  'xAI',
  'PixVerse',
  'Bria',
  'Mureka',
] as const

export const DEFAULT_NEW_RELEASE_DAYS = 90
export const DEFAULT_MAX_MODELS = 300

export type MakerSignals = {
  endpointId: string
  displayName?: string
  groupLabel?: string
  tags?: string[]
}

function blob(s: MakerSignals): string {
  return [s.endpointId, s.displayName ?? '', s.groupLabel ?? '', ...(s.tags ?? [])]
    .join(' ')
    .toLowerCase()
}

/** Listed maker, or null when the endpoint is outside the maker list. */
export function matchMaker(signals: MakerSignals): string | null {
  const id = signals.endpointId.toLowerCase()
  const text = blob(signals)

  if (/(^|\/)openai|gpt-image|\bsora\b/.test(id) || /\bopenai\b|\bgpt-image\b/.test(text)) {
    return 'OpenAI'
  }
  if (
    /(^|\/)google\/|nano-banana|imagen|veo|gemini/.test(id) ||
    /nano banana|imagen|\bveo\b|gemini/.test(text)
  ) {
    return 'Google'
  }
  if (/bytedance|seedance|seedream/.test(id) || /seedance|seedream/.test(text)) {
    return 'ByteDance'
  }
  // FLUX Pro / Max / Kontext only — not Schnell or Dev.
  if (
    /blackforest|flux-2-pro|flux-pro|flux\/pro|flux-max|flux\/max|kontext/.test(id) ||
    /black forest|flux pro|flux max|\bkontext\b/.test(text)
  ) {
    return 'Black Forest Labs'
  }
  if (/(^|\/)meta\/|facebook\/|llama-/.test(id) || /\bmeta\b|\bllama\b/.test(text)) {
    return 'Meta'
  }
  if (/minimax|hailuo|(^|\/)h3/.test(id) || /minimax|hailuo/.test(text)) {
    return 'MiniMax'
  }
  if (/kling/.test(id) || /\bkling\b/.test(text)) return 'Kling'
  if (/alibaba|wan-|qwen-image|qwen\//.test(id) || /\bwan\b|qwen image/.test(text)) {
    return 'Alibaba'
  }
  if (/sync-lipsync|synclabs|sync\.so|lipsync/.test(id) || /lipsync|sync labs/.test(text)) {
    return 'Sync Labs'
  }
  if (/latentsync/.test(id) || /latentsync/.test(text)) return 'LatentSync'
  if (/heygen/.test(id) || /heygen/.test(text)) return 'HeyGen'
  if (/(^|\/)xai\/|grok-imagine|grok\//.test(id) || /grok imagine|\bxai\b/.test(text)) {
    return 'xAI'
  }
  if (/pixverse/.test(id) || /pixverse/.test(text)) return 'PixVerse'
  if (/bria/.test(id) || /\bbria\b/.test(text)) return 'Bria'
  if (/mureka/.test(id) || /mureka/.test(text)) return 'Mureka'
  if (/recraft/.test(id) || /\brecraft\b/.test(text)) return 'Recraft'
  return null
}

export function isNewRelease(
  releasedAt: string | null | undefined,
  days: number,
  now = new Date()
): boolean {
  if (!releasedAt) return false
  const t = Date.parse(releasedAt)
  if (!Number.isFinite(t)) return false
  const age = now.getTime() - t
  return age >= 0 && age <= days * 24 * 60 * 60 * 1000
}

export type CatalogCandidate = {
  endpointId: string
  displayName: string
  maker: string | null
  releasedAt: string | null
  groupKey: string | null
  deprecated: boolean
  highlighted: boolean
  category: string
}

export type CatalogPick = {
  kept: CatalogCandidate[]
  dropped: Array<{ endpointId: string; reason: 'superseded' | 'cap' }>
}

/**
 * Cap the included set. Within a Fal group, drop deprecated and older
 * siblings first. Then drop oldest until maxModels.
 */
export function selectCatalog(included: CatalogCandidate[], maxModels: number): CatalogPick {
  const groups = new Map<string, CatalogCandidate[]>()
  for (const row of included) {
    const key = row.groupKey || row.endpointId
    const list = groups.get(key) ?? []
    list.push(row)
    groups.set(key, list)
  }

  const kept: CatalogCandidate[] = []
  const dropped: CatalogPick['dropped'] = []
  for (const list of groups.values()) {
    const sorted = [...list].sort((a, b) => {
      if (a.deprecated !== b.deprecated) return a.deprecated ? 1 : -1
      return dateRank(b.releasedAt) - dateRank(a.releasedAt)
    })
    kept.push(sorted[0]!)
    for (const rest of sorted.slice(1)) {
      dropped.push({ endpointId: rest.endpointId, reason: 'superseded' })
    }
  }

  kept.sort((a, b) => dateRank(b.releasedAt) - dateRank(a.releasedAt))
  if (kept.length > maxModels) {
    for (const extra of kept.splice(maxModels)) {
      dropped.push({ endpointId: extra.endpointId, reason: 'cap' })
    }
  }
  return { kept, dropped }
}

function dateRank(iso: string | null): number {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? t : 0
}

export type OutsideModel = CatalogCandidate & { why: string }

/** Up to 10 commercial models outside the policy, newest highlighted first. */
export function proposeAdditions(
  outside: CatalogCandidate[],
  limit = 10
): OutsideModel[] {
  const ranked = [...outside].sort((a, b) => {
    if (a.highlighted !== b.highlighted) return a.highlighted ? -1 : 1
    return dateRank(b.releasedAt) - dateRank(a.releasedAt)
  })
  return ranked.slice(0, limit).map((row) => ({
    ...row,
    why: `${row.displayName} is a commercial ${row.category || 'image/video'} model outside the maker list and older than the new-release window.`,
  }))
}
