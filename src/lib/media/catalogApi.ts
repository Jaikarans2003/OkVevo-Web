/**
 * Canonical media catalog for GET /api/gateway/media/models (B3).
 * No vendor fields; credits = fixed number or {low,high} for reference request.
 */
import { createHash } from 'node:crypto'

import { creditsFromUsd, MARGIN } from '@/lib/gateway/pricing'
import { sql } from '@/lib/db/client'

import { HOLD_MULTIPLIER } from './constants'

export type MediaCredits = number | { low: number; high: number }

export type MediaCatalogModel = {
  id: string
  display_name: string
  description: string
  type: 'image' | 'video'
  kind: 'model' | 'workflow'
  modes: string[]
  credits: MediaCredits
  released_at: string | null
}

type Row = {
  id: string
  display_name: string
  description: string
  type: 'image' | 'video'
  kind: 'model' | 'workflow'
  modes: string[]
  released_at: Date | null
  pricing: { unit?: string; unit_price?: number } | null
}

function creditsForRow(row: Row): MediaCredits {
  const unitPrice = Number(row.pricing?.unit_price ?? 0)
  const unit = String(row.pricing?.unit ?? '').toLowerCase()
  if (!(unitPrice > 0)) return 0

  // Reference request: 1 image or 5 s video × MARGIN (plan B3).
  let units = 1
  if (unit.includes('second')) units = 5
  else if (unit.includes('image')) units = 1
  else if (unit.includes('megapixel')) units = 1

  const lowUsd = unitPrice * units
  const lowCredits = creditsFromUsd(lowUsd * MARGIN).credits

  // Variable/token units → range with HOLD_MULTIPLIER high (Decision 3).
  if (unit.includes('token') || unit.includes('variable')) {
    return { low: lowCredits, high: lowCredits * HOLD_MULTIPLIER }
  }
  return lowCredits
}

export async function listMediaModels(opts: {
  type?: string
  mode?: string
  q?: string
}): Promise<{ models: MediaCatalogModel[]; etag: string }> {
  const type = opts.type?.trim() || null
  const mode = opts.mode?.trim() || null
  const q = opts.q?.trim() || null

  const rows = await sql<Row[]>`
    select
      m.id,
      m.display_name,
      m.description,
      m.type,
      m.kind,
      m.modes,
      m.released_at,
      (
        select r.pricing
          from public.media_model_routes r
         where r.model_id = m.id and r.available = true
         order by (r.pricing->>'unit_price')::numeric asc nulls last
         limit 1
      ) as pricing
    from public.media_models m
    where m.status = 'active'
      and m.type in ('image', 'video')
      and exists (
        select 1 from public.media_model_routes r
         where r.model_id = m.id and r.available = true
      )
      and (${type}::text is null or m.type = ${type})
      and (${mode}::text is null or ${mode} = any (m.modes))
      and (
        ${q}::text is null
        or m.display_name ilike '%' || ${q} || '%'
        or m.description ilike '%' || ${q} || '%'
        or exists (
          select 1 from unnest(m.modes) as mode
           where mode ilike '%' || ${q} || '%'
        )
      )
    order by m.released_at desc nulls last, m.display_name asc
  `

  const models: MediaCatalogModel[] = rows.map((row) => ({
    id: row.id,
    display_name: row.display_name,
    description: row.description,
    type: row.type,
    kind: row.kind,
    modes: row.modes ?? [],
    credits: creditsForRow(row),
    released_at: row.released_at ? row.released_at.toISOString() : null,
  }))

  const etag = createHash('sha1').update(JSON.stringify(models)).digest('hex')
  return { models, etag }
}
