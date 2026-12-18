import { NextRequest, NextResponse } from 'next/server';

import { verifyFalWebhook } from '@/lib/fal/verifyWebhook';
import { settleFalJob } from '@/lib/fal/handleQueue';
import { readGatewayJob } from '@/lib/gateway/debit';
import {
  claimMediaJobFinalizing,
  findMediaJobByVendorRequestId,
  finishMediaJob,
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

  const falStatus = (event.status ?? '').toUpperCase();
  const ok = falStatus === 'OK' || falStatus === 'COMPLETED';
  const failed = falStatus === 'ERROR' || falStatus === 'FAILED';
  if (!ok && !failed) {
    return NextResponse.json({ ok: true });
  }

  const gatewayJob = await readGatewayJob(requestId);
  if (gatewayJob) {
    const settled = ok
      ? await settleFalJob({
          requestId,
          ok: true,
          payload: event.payload,
          metrics: event.metrics,
        })
      : await settleFalJob({ requestId, ok: false, failureDetail: event.error ?? event.payload });
    // Late result from an old attempt, or the run moved to its next route.
    if (settled === 'ignored' || settled === 'failed_over') {
      return NextResponse.json({ ok: true, [settled]: true });
    }
  }

  // media_jobs settle even when gateway hold is missing (smoke / sweeper race).
  const mediaJob = await findMediaJobByVendorRequestId('fal', requestId);
  if (mediaJob?.state === 'running') {
    const won = await claimMediaJobFinalizing(mediaJob.id);
    if (won) {
      if (ok && event.payload && !gatewayJob) {
        // Copy outputs when gateway settle did not run.
        try {
          const { copyVendorOutputToStorage, extractOutputUrls } = await import(
            '@/lib/media/outputStorage'
          );
          const urls = extractOutputUrls(event.payload);
          for (let i = 0; i < urls.length; i++) {
            await copyVendorOutputToStorage({
              runId: mediaJob.run_id,
              sourceUrl: urls[i]!,
              index: i,
            });
          }
        } catch (err) {
          console.error('fal webhook media copy failed', mediaJob.id, err);
        }
      }
      await finishMediaJob(mediaJob, ok, ok ? 'webhook' : 'webhook_fail');
    }
  }

  return NextResponse.json({ ok: true });
}
