/**
 * Cloud Run Job. Reads FAL_BILLING_KEY from the environment (Secret Manager
 * mount on this job only). App Hosting never sees that secret. Never used
 * for generation. Postgres via DATABASE_URL (Secret Manager on this job).
 *
 * Media jobs priced from the price table: the vendor's full price against our cost (settleTableBill). The bill
 * hides a sale, so fal's free estimate is asked for the same request, with the same key.
 * Media jobs from before it: the bill at our markup, never above the charge.
 * No positive event after MEDIA_CAPTURE_TIMEOUT_MS ($0 events included — a later real bill can follow) → final at the hold + alert.
 * Other Fal jobs keep the creditsFromUsd capture and wait for a positive event.
 */
import {
  billFor,
  billingEventsFrom,
  captureCharge,
  captureLagMs,
  MEDIA_CAPTURE_TIMEOUT_MS,
  pickEvent,
  type BillingEvent,
} from '../src/lib/fal/capture';
import { askFalEstimates } from '../src/lib/fal/estimate';
import { sql } from '../src/lib/db/client';
import { captureCreditsOn } from '../src/lib/gateway/captureCredits';
import { absorbStrayFalBills, captureLateBill } from '../src/lib/media/finish';
import { finalizeMediaCapture, legacyMediaCredits } from '../src/lib/media/jobs';
import { sendOpsAlert } from '../src/lib/ops/alert';
import { alertStore } from '../src/lib/ops/alertStore';

type Row = {
  id: string;
  fal_request_id: string | null;
  estimated_credits: number;
  settled_credits: number | null;
  endpoint: string | null;
  created_at: Date;
  settled_at: Date | null;
  media_id: string | null;
  run_id: string | null;
};

function billingKey(): string {
  const key = process.env.FAL_BILLING_KEY?.trim();
  if (!key) throw new Error('FAL_BILLING_KEY missing');
  return key;
}

async function fetchEvents(requestId: string, startIso: string): Promise<{ status: number; events: BillingEvent[] }> {
  const url = new URL('https://api.fal.ai/v1/models/billing-events');
  url.searchParams.set('request_id', requestId);
  url.searchParams.set('start', startIso);
  url.searchParams.set('limit', '20');
  const res = await fetch(url, { headers: { Authorization: `Key ${billingKey()}` } });
  if (res.status !== 200) return { status: res.status, events: [] };
  return { status: 200, events: billingEventsFrom(await res.json()) };
}

async function alert(condition: string, id: string, text: string) {
  await sendOpsAlert({ severity: 'HIGH', condition, id, text }, { nowMs: Date.now(), store: alertStore(sql) });
}

async function main() {
  const rows = await sql<Row[]>`
    select g.id, g.fal_request_id, g.estimated_credits, g.settled_credits, g.endpoint, g.created_at, g.settled_at,
           m.id as media_id, m.run_id
      from public.gateway_jobs g
      left join public.media_jobs m on m.id = g.id
     where g.provider = 'fal' and g.status = 'settled' and g.captured = false
       and coalesce(m.vendor, 'fal') = 'fal'
     order by g.settled_at asc nulls first
     limit 80
  `;
  let captured = 0;
  let pending = 0;
  let timedOut = 0;
  for (const row of rows) {
    const requestId = row.fal_request_id || row.id;
    const created = row.created_at.getTime();
    const settledAt = row.settled_at?.getTime() ?? created;
    const { status, events } = await fetchEvents(requestId, new Date(created - 15 * 60 * 1000).toISOString());
    if (status === 403) {
      console.error(JSON.stringify({ severity: 'HIGH', condition: 'billing-key-403', id: 'capture' }));
      process.exit(2);
    }
    const ev = pickEvent(events, requestId);
    const bill = billFor(events, requestId);
    const costUsd = bill.costUsd;
    const hold = Number(row.estimated_credits || 0);
    const media = row.media_id && row.run_id;
    const late = Date.now() - settledAt > MEDIA_CAPTURE_TIMEOUT_MS;

    if (!ev) {
      const zeroEvent = events.some((e) => e.request_id === requestId);
      if (!media || !late) {
        pending += 1;
        continue;
      }
      const charged = Number(row.settled_credits ?? hold);
      const result = await captureCreditsOn({ requestId: row.id, falUsd: zeroEvent ? 0 : null, falCredits: charged });
      await finalizeMediaCapture({
        jobId: row.id,
        runId: row.run_id!,
        credits: charged,
        costUsd: null,
        kind: zeroEvent ? 'capture_zero_event' : 'capture_timeout',
      });
      await alert(
        zeroEvent ? 'fal-capture-zero' : 'fal-capture-timeout',
        row.id,
        `${row.endpoint}: ${zeroEvent ? 'only a $0 billing event' : 'no billing event'} in ${MEDIA_CAPTURE_TIMEOUT_MS / 60_000} min; final at the charge ${charged}`
      );
      if (!result.skipped) timedOut += 1;
      continue;
    }

    if (media) {
      let unanswered = false;
      const estimate = (model: string, input: Record<string, unknown>) =>
        askFalEstimates(billingKey(), [{ endpoint: model, input }]).then(
          ([e]) => e ?? null,
          (err) => {
            // Past the limit the job is settled without it; before, the next run asks again.
            if (late) return null;
            unanswered = true;
            throw err;
          }
        );
      const outcome = await captureLateBill({ jobId: row.id, ...bill, estimate }).catch((err) => {
        if (unanswered) return 'later' as const;
        throw err;
      });
      if (outcome === 'later') {
        pending += 1;
        continue;
      }
      if (!outcome) continue;
      if (outcome.kind === 'absorbed_cost_overage') {
        await alert('fal-over-reserve', row.id, `${row.endpoint}: billed ${costUsd}, above the charge; absorbed ${outcome.absorbedCredits}`);
      }
      if (!outcome.skipped) captured += 1;
    } else {
      const charge = captureCharge(costUsd, hold, (await legacyMediaCredits(costUsd)).credits);
      const result = await captureCreditsOn({ requestId: row.id, falUsd: costUsd, falCredits: charge.falCredits });
      if (result.overReserve) {
        await alert('fal-over-reserve', row.id, `Fal billed more than reserve on ${row.endpoint}; absorbed`);
      }
      if (!result.skipped) captured += 1;
    }
    if (ev.timestamp) {
      const lag = captureLagMs(settledAt, ev.timestamp);
      if (lag != null) console.log(JSON.stringify({ captureLagMs: lag, id: row.id }));
    }
  }
  const strayBills = await absorbStrayFalBills(fetchEvents);
  console.log(JSON.stringify({ captured, pending, timedOut, strayBills, looked: rows.length }));
  await sql.end({ timeout: 5 });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'capture failed');
  process.exit(1);
});
