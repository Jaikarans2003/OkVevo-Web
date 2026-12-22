/**
 * Canonical media catalog for GET /api/gateway/media/models (B3, r6 Decision 14/18).
 * No vendor fields, except `inputs` on workflows: their own input schema
 * (HF JSON schema), so the agent can ask for the clip / photos they need. `credits` = one number: the hold for a reference job
 * (1 image / 5 s video) = highest route price from resolve_media_price, the
 * same rule as the quote. `sale` from media_price_sale on that route.
 */
import { createHash } from 'node:crypto'

import { sql } from '@/lib/db/client'

export type MediaSale = {
  /** OkVevo's lowest price in the previous 30 days (never the vendor's). */
  was_price_credits: number
  now_price_credits: number
  /** Fixed end; null = "Limited time, may end without notice". */
  ends_at: string | null
  /** Count down to ends_at only for an OkVevo promotion with show_countdown. */
  countdown: boolean
}

export type MediaCatalogModel = {
  id: string
  display_name: string
  description: string
  type: 'image' | 'video'
  kind: 'model' | 'workflow'
  modes: string[]
  credits: number
  sale: MediaSale | null
  released_at: string | null
  /** Workflows only: required inputs + JSON schema of the vendor route. */
  inputs?: unknown
}

type Row = {
  id: string
  display_name: string
  description: string
  type: 'image' | 'video'
  kind: 'model' | 'workflow'
  modes: string[]
  released_at: Date | null
  price_credits: number
  was_price_credits: number | null
  now_price_credits: number | null
  sale_ends_at: Date | null
  show_countdown: boolean | null
  inputs: unknown
}

export async function listMediaModels(opts: {
  type?: string
  mode?: string
  q?: string
}): Promise<{ models: MediaCatalogModel[]; etag: string }> {
  const type = opts.type?.trim() || null
  const mode = opts.mode?.trim() || null
  const q = opts.q?.trim() || null

  // ponytail: prices every listed route per request in SQL; cache by ETag/min if the catalog outgrows ~300 models.
  const rows = await sql<Row[]>`
    select
      m.id, m.display_name, m.description, m.type, m.kind, m.modes, m.released_at,
      best.price_credits,
      (select r.vendor_input_schema -> 'json_schema'
         from public.media_model_routes r
        where r.model_id = m.id and r.available and r.vendor_input_schema ? 'json_schema'
        order by r.vendor = 'higgsfield' desc
        limit 1) as inputs,
      s.was_price_credits, s.now_price_credits, s.ends_at as sale_ends_at, s.show_countdown
    from public.media_models m
    cross join lateral (
      select r.vendor, r.vendor_model_id, p.price_credits
        from public.media_model_routes r
        cross join lateral public.resolve_media_price(r.vendor, r.vendor_model_id, 'default') p
       where r.model_id = m.id and r.available and p.price_credits is not null
       order by p.price_credits desc
       limit 1
    ) best
    left join lateral public.media_price_sale(best.vendor, best.vendor_model_id, 'default') s on true
    where m.status = 'active'
      and m.type in ('image', 'video')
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
    credits: row.price_credits,
    sale:
      row.was_price_credits != null && row.now_price_credits != null
        ? {
            was_price_credits: row.was_price_credits,
            now_price_credits: row.now_price_credits,
            ends_at: row.sale_ends_at ? row.sale_ends_at.toISOString() : null,
            countdown: row.show_countdown === true,
          }
        : null,
    released_at: row.released_at ? row.released_at.toISOString() : null,
    ...(row.kind === 'workflow' && row.inputs ? { inputs: row.inputs } : {}),
  }))

  const etag = createHash('sha1').update(JSON.stringify(models)).digest('hex')
  return { models, etag }
}
