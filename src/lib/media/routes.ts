/**
 * Load available vendor routes for a canonical model id.
 */
import { sql } from '@/lib/db/client'
import type { VendorInputSchema } from '@/lib/fal/catalogEligibility'

import type { Vendor } from './vendors'

export type DbMediaRoute = {
  vendor: Vendor
  vendor_model_id: string
  pricing: { unit?: string; unit_price?: number; price_source?: string } | null
  vendor_input_schema: Partial<VendorInputSchema> | null
}

export async function listAvailableRoutes(modelId: string): Promise<DbMediaRoute[]> {
  return sql<DbMediaRoute[]>`
    select vendor, vendor_model_id, pricing, vendor_input_schema
    from public.media_model_routes
    where model_id = ${modelId} and available = true
  `
}

export async function resolveActiveModelId(endpointOrId: string): Promise<string | null> {
  const id = endpointOrId.trim()
  if (!id) return null

  const byId = await sql<{ id: string }[]>`
    select id from public.media_models
    where id = ${id} and status = 'active'
    limit 1
  `
  if (byId[0]?.id) return byId[0].id

  const byVendor = await sql<{ model_id: string }[]>`
    select r.model_id
    from public.media_model_routes r
    join public.media_models m on m.id = r.model_id
    where r.vendor_model_id = ${id}
      and r.available = true
      and m.status = 'active'
    limit 1
  `
  return byVendor[0]?.model_id ?? null
}
