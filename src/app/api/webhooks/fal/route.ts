import { NextRequest, NextResponse } from 'next/server';

import { verifyFalWebhook } from '@/lib/fal/verifyWebhook';
import { settleFalJob } from '@/lib/fal/handleQueue';
import { readGatewayJob } from '@/lib/gateway/debit';
import {
  claimMediaJobFinalizing,
  findMediaJobByVendorRequestId,
  insertMediaSettlement,
  markMediaJobTerminal,
} from '@/lib/media/jobs';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const rawBody = Buffer.from(await req.arrayBuffer());

  const falAuth = await verifyFalWebhook(
    {
      requestId: req.headers.get('x-fal-webhook-request-id'),
      userId: req.headers.get('x-fal-webhook-user-id'),
      timestamp: req.headers.get('x-fal-webhook-timestamp'),
      signature: req.headers.get('x-fal-webhook-signature'),
    },
    rawBody
  );
  if (!falAuth.ok) {
    return NextResponse.json({ error: falAuth.error }, { status: falAuth.status });
  }

  let event: {
    request_id?: string;
    status?: string;
    error?: string;
    payload?: unknown;
    metrics?: unknown;
  };
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return NextResponse.json({ error: 'invalid json' }, { status: 400 });
  }

  const requestId =
    event.request_id || req.headers.get('x-fal-webhook-request-id') || '';
  if (!requestId) {
    return NextResponse.json({ ok: true });
  }

  const job = await readGatewayJob(requestId);
  if (!job) {
    return NextResponse.json({ ok: true });
  }

  const falStatus = (event.status ?? '').toUpperCase();
  const ok = falStatus === 'OK';
  const failed = falStatus === 'ERROR';
  if (ok) {
    await settleFalJob({
      requestId,
      ok: true,
      payload: event.payload,
      metrics: event.metrics,
    });
  } else if (failed) {
    await settleFalJob({ requestId, ok: false });
  }

  if (ok || failed) {
    const mediaJob = await findMediaJobByVendorRequestId('fal', requestId);
    if (mediaJob?.state === 'running') {
      const won = await claimMediaJobFinalizing(mediaJob.id);
      if (won) {
        const credits = ok
          ? (mediaJob.held_credits ?? mediaJob.approved_credits ?? 0)
          : 0;
        await insertMediaSettlement({
          runId: mediaJob.run_id,
          jobId: mediaJob.id,
          credits,
          kind: ok ? 'webhook' : 'webhook_fail',
        });
        await markMediaJobTerminal(mediaJob.id, ok ? 'completed' : 'failed', credits);
      }
    }
  }

  return NextResponse.json({ ok: true });
}
