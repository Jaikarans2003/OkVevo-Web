/**
 * Canonical media catalog for GET /api/gateway/media/models (B3, r6 Decision 14/18).
 * No vendor fields, except `inputs` on workflows: their own input schema
 * (HF JSON schema), so the agent can ask for the clip / photos they need.
 * Prices = each route's live price at its own default settings, stored by catalog sync
 * (`route.pricing`), lowest to highest; `credits` = the highest (v1.0.1 reads it).
 * The quote re-prices the exact request. `sale`: media_price_sale's earlier low on the top route against the list price shown.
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
  credits_min: number
  credits_max: number
  /** One per route, lowest first: the price and the default settings it is for. */
  prices: Array<{ credits: number; settings: Record<string, unknown> }>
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
  prices: Array<{ credits: number; settings: Record<string, unknown> }>
  was_price_credits: number | null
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

  const rows = await sql<Row[]>`
    select
      m.id, m.display_name, m.description, m.type, m.kind, m.modes, m.released_at,
      best.prices,
      (select r.vendor_input_schema -> 'json_schema'
         from public.media_model_routes r
        where r.model_id = m.id and r.available and r.vendor_input_schema ? 'json_schema'
        order by r.vendor = 'higgsfield' desc
        limit 1) as inputs,
      s.was_price_credits, s.ends_at as sale_ends_at, s.show_countdown
    from public.media_models m
    cross join lateral (
      select jsonb_agg(
               jsonb_build_object('credits', p.price_credits, 'settings', coalesce(r.pricing -> 'settings', '{}'))
               order by p.price_credits
             ) as prices,
             (array_agg(r.vendor order by p.price_credits desc))[1] as vendor,
             (array_agg(r.vendor_model_id order by p.price_credits desc))[1] as vendor_model_id,
             (array_agg(r.pricing ->> 'tier_key' order by p.price_credits desc))[1] as tier_key,
             (array_agg(r.pricing ->> 'cost_source' order by p.price_credits desc))[1] as cost_source
        from public.media_model_routes r
        -- The stored listed cost re-priced now, so a promotion that starts or ends shows at once.
        cross join lateral public.resolve_media_price(
          r.vendor, r.vendor_model_id, r.pricing ->> 'tier_key',
          (r.pricing ->> 'reference_cost_usd')::numeric, now(), (r.pricing ->> 'reference_list_cost_usd')::numeric
        ) p
       where r.model_id = m.id and r.available and (r.pricing ->> 'reference_cost_usd')::numeric > 0 and p.price_credits > 0
    ) best
    -- Sale history prices the unscaled row; only a live list price is the same request.
    left join lateral public.media_price_sale(best.vendor, best.vendor_model_id, best.tier_key) s on best.cost_source = 'live'
    where m.status = 'active'
      and best.prices is not null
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

  const models: MediaCatalogModel[] = rows.map((row) => {
    const credits = row.prices.at(-1)!.credits
    return {
      id: row.id,
      display_name: row.display_name,
      description: row.description,
      type: row.type,
      kind: row.kind,
      modes: row.modes ?? [],
      credits,
      credits_min: row.prices[0]!.credits,
      credits_max: credits,
      prices: row.prices,
      sale:
        row.was_price_credits != null && row.was_price_credits > credits
          ? {
              was_price_credits: row.was_price_credits,
              now_price_credits: credits,
              ends_at: row.sale_ends_at ? row.sale_ends_at.toISOString() : null,
              countdown: row.show_countdown === true,
            }
          : null,
      released_at: row.released_at ? row.released_at.toISOString() : null,
      ...(row.kind === 'workflow' && row.inputs ? { inputs: row.inputs } : {}),
    }
  })

  const etag = createHash('sha1').update(JSON.stringify(models)).digest('hex')
  return { models, etag }
}
