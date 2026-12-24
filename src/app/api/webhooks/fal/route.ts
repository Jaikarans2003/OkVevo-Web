/**
 * fal webhook: verify, save the raw result on its attempt, answer 200 (5xx if the
 * save fails, so fal resends). No file copy or charge here; the wait route or the
 * every-minute timer finishes the job, re-fetching fal's result with our own key.
 */
import { NextRequest, NextResponse } from 'next/server';

import { vendors } from '@/lib/media/vendors';
import { saveWebhookResult } from '@/lib/media/webhookSave';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const rawBody = Buffer.from(await req.arrayBuffer());
  const event = await vendors.fal.readWebhook(req.headers, rawBody);
  if (!event.ok) {
    return NextResponse.json({ error: event.error }, { status: event.status });
  }
  if (!event.requestId) return NextResponse.json({ ok: true });
  try {
    const saved = await saveWebhookResult({
      vendor: 'fal',
      attemptKey: req.nextUrl.searchParams.get('attempt'),
      requestId: event.requestId,
      state: event.state,
      result: event.state === 'failed' ? event.failureDetail : event.payload,
    });
    return NextResponse.json({ ok: true, [saved]: true });
  } catch (err) {
    console.error('fal webhook save failed', event.requestId, err);
    return NextResponse.json({ error: 'not saved' }, { status: 500 });
  }
}
