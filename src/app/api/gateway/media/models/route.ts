import { NextRequest, NextResponse } from 'next/server'

import { auth } from '@/lib/firebase-admin'
import { gatewayIdToken } from '@/lib/gateway/auth'
import { invalidTokenResponse } from '@/lib/gateway/httpErrors'
import { listMediaModels } from '@/lib/media/catalogApi'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const idToken = gatewayIdToken(request)
  if (!idToken) return invalidTokenResponse()
  try {
    await auth.verifyIdToken(idToken)
  } catch {
    return invalidTokenResponse()
  }

  const url = request.nextUrl
  const type = url.searchParams.get('type') ?? undefined
  const mode = url.searchParams.get('mode') ?? undefined
  const q = url.searchParams.get('q') ?? undefined

  try {
    const { models, etag } = await listMediaModels({ type, mode, q })
    const inm = request.headers.get('if-none-match')
    if (inm && inm.replace(/"/g, '') === etag) {
      return new NextResponse(null, {
        status: 304,
        headers: {
          ETag: `"${etag}"`,
          'Cache-Control': 'private, max-age=300',
        },
      })
    }
    return NextResponse.json(
      { data: models },
      {
        headers: {
          ETag: `"${etag}"`,
          'Cache-Control': 'private, max-age=300',
        },
      }
    )
  } catch (err) {
    console.error('gateway: media models failed', err)
    return NextResponse.json(
      {
        error: {
          message: 'media catalog unavailable',
          type: 'server_error',
          code: 'internal_error',
        },
      },
      { status: 502 }
    )
  }
}
