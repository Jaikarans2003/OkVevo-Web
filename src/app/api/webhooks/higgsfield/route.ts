/**
 * Higgsfield Standard Webhooks receiver: verify, save the raw result on its
 * attempt, answer 200 (5xx if the save fails, so Higgsfield resends). The wait
 * route or the every-minute timer finishes the job. Requires HF_WEBHOOK_SECRET.
 */
import { NextRequest, NextResponse } from 'next/server'

import { vendors } from '@/lib/media/vendors'
import { saveWebhookResult } from '@/lib/media/webhookSave'

export const runtime = 'nodejs'

export async function POST(req: NextRequest) {
  const rawBody = Buffer.from(await req.arrayBuffer())
  const event = await vendors.higgsfield.readWebhook(req.headers, rawBody)
  if (!event.ok) {
    return NextResponse.json({ error: event.error }, { status: event.status })
  }
  if (!event.requestId) return NextResponse.json({ ok: true })
  try {
    const saved = await saveWebhookResult({
      vendor: 'higgsfield',
      attemptKey: req.nextUrl.searchParams.get('attempt'),
      requestId: event.requestId,
      state: event.state,
      result: event.state === 'failed' ? event.failureDetail : event.payload,
    })
    return NextResponse.json({ ok: true, [saved]: true })
  } catch (err) {
    console.error('hf webhook save failed', event.requestId, err)
    return NextResponse.json({ error: 'not saved' }, { status: 500 })
  }
}
