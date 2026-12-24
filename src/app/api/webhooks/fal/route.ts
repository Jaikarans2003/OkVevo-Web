import { NextRequest, NextResponse } from 'next/server';

import { settleFalJob } from '@/lib/fal/handleQueue';
import { readGatewayJob } from '@/lib/gateway/debit';
import {
  claimMediaJobFinalizing,
  findMediaJobByVendorRequestId,
  finishMediaJob,
} from '@/lib/media/jobs';
import { vendors } from '@/lib/media/vendors';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const rawBody = Buffer.from(await req.arrayBuffer());

  const event = await vendors.fal.readWebhook(req.headers, rawBody);
  if (!event.ok) {
    return NextResponse.json({ error: event.error }, { status: event.status });
  }
  const { requestId } = event;
  if (!requestId) {
    return NextResponse.json({ ok: true });
  }
  const ok = event.state === 'success';
  if (event.state === 'pending') {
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
      : await settleFalJob({ requestId, ok: false, failureDetail: event.failureDetail });
    // Late result from an old attempt, or the run moved to its next route.
    if (settled === 'ignored' || settled === 'failed_over' || settled === 'busy') {
      return NextResponse.json({ ok: true, [settled]: true });
    }
    // Output not saved, nothing charged: ask fal to deliver again.
    if (settled === 'retry') return NextResponse.json({ error: 'output not saved' }, { status: 500 });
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
