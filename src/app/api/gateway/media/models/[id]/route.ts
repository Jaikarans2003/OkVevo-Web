/**
 * One media model's settings in OkVevo names (W2): allowed values or limits, defaults and
 * required files, merged across its vendors. No prices: the quote prices the exact request.
 */
import { NextRequest, NextResponse } from 'next/server'

import { sql } from '@/lib/db/client'
import { auth } from '@/lib/firebase-admin'
import { gatewayIdToken } from '@/lib/gateway/auth'
import { invalidTokenResponse } from '@/lib/gateway/httpErrors'
import { modelSettings, type RouteSchema } from '@/lib/media/canonical'
import { mediaErrorResponse } from '@/lib/media/errors'
import { findModel } from '@/lib/media/request'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const idToken = gatewayIdToken(request)
  if (!idToken) return invalidTokenResponse()
  try {
    await auth.verifyIdToken(idToken)
  } catch {
    return invalidTokenResponse()
  }

  try {
    const { id } = await ctx.params
    const found = await findModel(decodeURIComponent(id))
    if ('nearest' in found) return mediaErrorResponse('model_not_found', { nearest: found.nearest })
    const [model] = await sql<
      { id: string; display_name: string; description: string; type: 'image' | 'video'; kind: string; modes: string[] }[]
    >`
      select id, display_name, description, type, kind, modes from public.media_models where id = ${found.id}
    `
    const routes = await sql<{ vendor_input_schema: RouteSchema | null }[]>`
      select vendor_input_schema from public.media_model_routes
       where model_id = ${found.id} and available
       order by vendor, vendor_model_id
    `
    if (!model || routes.length === 0) return mediaErrorResponse('model_unavailable')
    return NextResponse.json({
      data: {
        ...model,
        modes: model.modes ?? [],
        settings: modelSettings(
          routes.map((r) => r.vendor_input_schema ?? {}),
          model.type
        ),
      },
    })
  } catch (err) {
    console.error('gateway: media model detail failed', err)
    return mediaErrorResponse('internal_error')
  }
}
