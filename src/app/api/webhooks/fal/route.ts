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

  const falStatus = (event.status ?? '').toUpperCase();
  const ok = falStatus === 'OK' || falStatus === 'COMPLETED';
  const failed = falStatus === 'ERROR' || falStatus === 'FAILED';
  if (!ok && !failed) {
    return NextResponse.json({ ok: true });
  }

  const gatewayJob = await readGatewayJob(requestId);
  if (gatewayJob) {
    if (ok) {
      await settleFalJob({
        requestId,
        ok: true,
        payload: event.payload,
        metrics: event.metrics,
      });
    } else {
      await settleFalJob({ requestId, ok: false });
    }
  }

  // media_jobs settle even when gateway hold is missing (smoke / sweeper race).
  const mediaJob = await findMediaJobByVendorRequestId('fal', requestId);
  if (mediaJob?.state === 'running') {
    const won = await claimMediaJobFinalizing(mediaJob.id);
    if (won) {
      const credits = ok
        ? (mediaJob.held_credits ?? mediaJob.approved_credits ?? 0)
        : 0;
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
      await insertMediaSettlement({
        runId: mediaJob.run_id,
        jobId: mediaJob.id,
        credits,
        kind: ok ? 'webhook' : 'webhook_fail',
      });
      await markMediaJobTerminal(mediaJob.id, ok ? 'completed' : 'failed', credits);
    }
  }

  return NextResponse.json({ ok: true });
}
