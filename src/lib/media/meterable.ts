/**
 * Gateway meter gate: registry route when present, else live Fal pricing.
 * Hidden/unavailable registry rows stay refuse-closed.
 */
import { getEndpointPricing } from '@/lib/fal/client'
import { quantity } from '@/lib/fal/quantity'
import { sql } from '@/lib/db/client'

function unitMeterable(unit: string | undefined): boolean {
  if (!unit) return false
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

export async function isMeterableEndpoint(endpoint: string): Promise<boolean> {
  const id = endpoint.trim()
  if (!id) return false

  const rows = await sql`
    select available
    from public.media_model_routes
    where vendor = 'fal' and vendor_model_id = ${id}
    limit 1
  `
  if (rows.length > 0) return Boolean(rows[0].available)

  const pricing = await getEndpointPricing(id)
  return Boolean(pricing && pricing.unitPrice > 0 && unitMeterable(pricing.unit))
}
