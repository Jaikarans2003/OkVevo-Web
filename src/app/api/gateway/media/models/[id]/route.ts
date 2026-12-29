/**
 * One media model's settings in OkVevo names (W2): allowed values or limits, defaults and
 * required files, merged across its vendors. No prices: the quote prices the exact request.
 */
import { NextRequest, NextResponse } from 'next/server'

import { auth } from '@/lib/firebase-admin'
import { gatewayIdToken } from '@/lib/gateway/auth'
import { invalidTokenResponse } from '@/lib/gateway/httpErrors'
import { mediaErrorResponse } from '@/lib/media/errors'
import { findProduct, productDetail } from '@/lib/media/products'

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
    const product = await findProduct(decodeURIComponent(id))
    if ('nearest' in product) return mediaErrorResponse('model_not_found', { nearest: product.nearest })
    return NextResponse.json({ data: productDetail(product) })
  } catch (err) {
    console.error('gateway: media model detail failed', err)
    return mediaErrorResponse('internal_error')
  }
}
