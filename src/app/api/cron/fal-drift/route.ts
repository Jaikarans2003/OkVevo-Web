/**
 * Cloud Scheduler every 12h → POST Authorization: Bearer CRON_SECRET.
 * Schema drift vs pinned OpenAPI, abandoned holds, and the ledger against the wallets.
 * What fal billed against our own costs is checked in /api/cron/media-reconcile.
 */

import { NextRequest, NextResponse } from 'next/server';

import { env } from '@/config/env';
import { sql } from '@/lib/db/client';
import { gatewayJobRowToData } from '@/lib/db/wallet';
import { sweepStuckDispatching } from '@/lib/fal/handleQueue';
import { readGatewayJob } from '@/lib/gateway/debit';
import { checkHold } from '@/lib/media/timer';
import { falSchemaUrl, PINNED_SCHEMAS, schemaDrift } from '@/lib/fal/falSchema';
import { holdCountsAsAbandoned } from '@/lib/fal/holdSweep';
import { findLedgerMismatches } from '@/lib/billing/ledgerInvariant';
import { vendorOfSnapshot, vendors } from '@/lib/media/vendors';
import { alertLogLine, sendOpsAlert, utcDay, type AlertSeverity } from '@/lib/ops/alert';
import { alertStore, setOpsAlert } from '@/lib/ops/alertStore';

export const runtime = 'nodejs';

async function alertOnce(
  severity: AlertSeverity,
  condition: string,
  id: string,
  text: string,
  nowMs: number
) {
  await sendOpsAlert(
    { severity, condition, id, text },
    { nowMs, store: alertStore(sql) }
  );
}

function authorized(request: NextRequest): boolean {
  const secret = env.cronSecret;
  const token = /^Bearer\s+(\S+)/i.exec(request.headers.get('authorization') || '')?.[1];
  return Boolean(secret && token && token === secret);
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const nowMs = Date.now();

  // Input-schema drift: pinned (src/lib/fal/schemas) vs live Fal OpenAPI.
  // A required-field or enum change breaks request bodies → HIGH (email).
  // Re-pin: npx tsx scripts/pin-fal-schemas.ts, then mirror to hermes-agent.
  const schemaLines: { endpoint: string; level: string; note: string }[] = [];
  for (const id of Object.keys(PINNED_SCHEMAS)) {
    let found;
    try {
      const res = await fetch(falSchemaUrl(id), { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      found = schemaDrift(id, PINNED_SCHEMAS[id].openapi, await res.json());
    } catch (err) {
      found = [{ endpoint: id, level: 'INFO' as const, note: `live schema fetch failed: ${String(err)}` }];
    }
    for (const line of found) {
      schemaLines.push(line);
      await alertOnce(line.level, 'schema-drift', id, `${line.level} fal schema drift ${id}: ${line.note}`, nowMs);
    }
  }

  const sweep = { settled: 0, released: 0, left: 0, alerted: 0, unknown: 0 };
  const submittedRows = await sql`select * from gateway_jobs where status = 'submitted'`;
  for (const row of submittedRows) {
    const id = row.id as string;
    const data = gatewayJobRowToData(row as Record<string, unknown>);
    // Holds off fal's queue are polled by the media sweeper (the vendor's own key), which only sees media_jobs rows.
    const vendor = vendors[vendorOfSnapshot(data?.priceSnapshot)];
    if (!vendor.falQueue && (await sql`select 1 from public.media_jobs where id = ${id}`).length > 0) continue;
    const created = (data?.createdAt as Date | undefined)?.getTime() ?? nowMs;
    const dispatchedAtMs = (data?.dispatchedAt as Date | undefined)?.getTime() ?? null;
    if (
      !holdCountsAsAbandoned({
        status: 'submitted',
        createdAtMs: created,
        dispatchedAtMs,
        nowMs,
        falRequestId: data?.falRequestId as string | undefined,
      })
    ) {
      continue;
    }
    if (!vendor.falQueue) {
      sweep.alerted += 1;
      await alertOnce('HIGH', 'hold-unknown', id, `submitted ${vendor.name} hold ${id} has no media job row; not polled here`, nowMs);
      continue;
    }
    // The minute timer finishes or returns every job within its time limit; this is the backstop.
    await checkHold(id).catch((err) => console.error('12-hour check failed', id, err));
    const status = (await readGatewayJob(id))?.status;
    if (status === 'settled') sweep.settled += 1;
    else if (status === 'released') sweep.released += 1;
    else {
      sweep.left += 1;
      sweep.alerted += 1;
      await alertOnce('HIGH', 'hold-unknown', id, `submitted hold ${id} is still open after 6 h; credits held`, nowMs);
    }
  }

  // A `reserved` hold (never submitted to Fal, no request id) past the
  // abandoned threshold gets ONE HIGH alert per UTC day. NEVER auto-release
  // and NEVER resubmit: only a human can tell Fal did not run the job (Fal
  // dashboard usage page for its window) and then return the credits with
  // releaseCredits, the same compare-and-set. HIGH log lines email via
  // Cloud Monitoring until resolved.
  const reservedRows = await sql`select * from gateway_jobs where status in ('reserved', 'dispatching')`;
  for (const row of reservedRows) {
    const id = row.id as string;
    const data = gatewayJobRowToData(row as Record<string, unknown>);
    if (data?.status === 'dispatching' && (await sweepStuckDispatching(id, nowMs))) {
      sweep.unknown += 1;
      continue;
    }
    const created = (data?.createdAt as Date | undefined)?.getTime() ?? nowMs;
    const dispatchedAtMs = (data?.dispatchedAt as Date | undefined)?.getTime() ?? null;
    if (
      !holdCountsAsAbandoned({
        status: typeof data?.status === 'string' ? data.status : 'reserved',
        createdAtMs: created,
        dispatchedAtMs,
        nowMs,
        falRequestId: data?.falRequestId as string | undefined,
      })
    ) {
      continue;
    }
    sweep.alerted += 1;
    await alertOnce(
      'HIGH',
      'hold-reserved-no-fal-id',
      id,
      `reserved hold ${id} older than 30m has no Fal request id; not released, not resubmitted. ` +
        'Check the Fal usage page for its window, then return the credits with releaseCredits',
      nowMs
    );
  }

  // Nightly ledger invariant: sum(ledger) − open holds == cached balances.
  const ledgerMismatches = await findLedgerMismatches(sql);
  for (const m of ledgerMismatches) {
    await alertOnce(
      'HIGH',
      'ledger-mismatch',
      m.billingAccountId,
      `ledger mismatch wallet ${m.billingAccountId}: ` +
        `allocΔ=${m.allocDelta} topUpΔ=${m.topUpDelta} ` +
        `(cache ${m.allocationBalance}/${m.topUpBalance}, ` +
        `ledger ${m.ledgerAlloc}/${m.ledgerTopUp}, ` +
        `holds ${m.holdAlloc}/${m.holdTopUp})`,
      nowMs
    );
  }

  await setOpsAlert(sql, 'falDrift-heartbeat', {
    checkedAt: new Date().toISOString(),
    drift: 0,
    schemaDrift: schemaLines.length,
    sweep,
    ledgerMismatches: ledgerMismatches.length,
  });
  // Cloud Monitoring counts this line. The job runs every 12h; the absence
  // policy is 23h. GCP rejects windows over 23h30m, which a daily series would
  // false-alarm inside.
  console.error(
    alertLogLine({
      day: utcDay(nowMs),
      severity: 'INFO',
      condition: 'heartbeat',
      id: 'fal-drift',
      text: 'fal-drift heartbeat',
      resolved: false,
    })
  );

  const unknownHoldRows = await sql`select id from gateway_jobs where status = 'unknown'`;
  for (const row of unknownHoldRows) {
    const id = row.id as string;
    sweep.alerted += 1;
    await alertOnce(
      'HIGH',
      'hold-unknown',
      id,
      `hold ${id} is unknown (Fal submit outcome not known); credits held, not resubmitted. ` +
        'Check the Fal usage page for its window, then return the credits with releaseCredits',
      nowMs
    );
  }

  return NextResponse.json({
    ok: true,
    drift: [],
    schemaDrift: schemaLines,
    sweep,
    ledgerMismatches: ledgerMismatches.length,
  });
}
