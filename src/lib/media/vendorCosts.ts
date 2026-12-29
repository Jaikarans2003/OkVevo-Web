/**
 * What the vendors charge now, next to what we saved (information for /admin). Every price line
 * is asked as one job with its own settings and compared with our cost for the same job, before
 * any vendor sale. Nothing here changes a price. Karan is told only when a cost goes up.
 */
import { sql } from '@/lib/db/client'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'

import { fieldValues } from './canonical'
import { SAMPLE_FACTS, SAMPLE_MEDIA } from './higgsfieldMap'
import type { PriceLine, Settings } from './priceJob'
import { exampleOf } from './priceLoad'
import { listProducts, pricingSettings, type Product, type VendorModel } from './products'
import { vendorBody } from './rowPrice'
import { vendors } from './vendors'

type Args = Record<string, unknown>

/** The same cost: half a percent, or the vendor's rounding to a tenth of a cent. */
export const isHigher = (now: number, saved: number) => now > saved * 1.005 && now - saved > 0.0011

/** The request fields that make a job use this price line; null when only a file can. */
export function settingsFor(model: VendorModel, line: Pick<PriceLine, 'when'>): Args | null {
  const set: Args = {}
  for (const [key, want] of Object.entries(line.when)) {
    const rule = model.measure.settings?.[key] ?? { field: key }
    if (!('field' in rule)) continue
    const field = rule.field
    const shown = (v: unknown) => {
      const label = String(v === true ? 'on' : v === false ? 'off' : v).toLowerCase()
      return [rule.map?.[label] ?? label, rule.map?.[String(v)], String(v).toLowerCase()]
    }
    const p = (model.schema.properties as Record<string, { type?: string; minimum?: number; maximum?: number }>)[field]
    const range = p?.type === 'integer' && p.minimum != null && p.maximum != null ? Array.from({ length: Math.min(p.maximum - p.minimum, 60) + 1 }, (_, i) => p.minimum! + i) : []
    const value = [...fieldValues(model.schema, field), ...(p?.type === 'boolean' ? [true, false] : []), ...range].find((v) => shown(v).includes(want))
    if (value !== undefined) set[field] = value
    else if (rule.else !== want) return null
  }
  return set
}

/** One job that uses this line, priced by us, with files the vendor can really open. */
export function probe(model: VendorModel, type: Product['type'], line: PriceLine, s: Settings, more: Args = {}, files: Parameters<typeof exampleOf>[4] = SAMPLE_FACTS) {
  const set = settingsFor(model, line)
  if (!set) return null
  try {
    const x = exampleOf(model, type, s, { ...set, ...more }, files)
    return Object.entries(line.when).every(([k, v]) => x.usage.settings[k] === v) ? x : null
  } catch {
    return null
  }
}

/** The vendor's own body with the public sample files in it. */
export const sampleBody = (model: VendorModel, body: Args): Args =>
  JSON.parse(JSON.stringify(vendorBody(body, model.send)).replaceAll(/https:\/\/x\/[a-z.0-9]+\.(png|mp4|mp3)/g, (_, x: string) => SAMPLE_MEDIA[x === 'mp4' ? 'video' : x === 'mp3' ? 'audio' : 'image'])) as Args

type Open = { id: string; vendor: string; path: string; meter: string; when: Record<string, string>; usd: number; before: number | null }
/** Per price line: when we first saw the vendor's sale of `off` percent, and its full price of `usd` above our saved cost. */
export type Seen = Record<string, { off?: number; sale?: string; usd?: number; up?: string }>
export const lineKey = (l: { meter: string; when: Record<string, string> }) => `${l.meter} ${JSON.stringify(l.when)}`
type Check = { base: { usd: number; unit: string; first_usd: number } | null; seen: Seen }
type Ask = { model: VendorModel; line: Open; args: Args; ours: number }

/** Checks every model on sale, longest ago first, or only `path`. Stops asking at the deadline; the next run goes on from there. */
export async function checkVendorCosts(o: { path?: string; budgetMs?: number } = {}): Promise<{ models: number; compared: number; up: number; leftOver: number }> {
  const deadline = Date.now() + (o.budgetMs ?? 240_000)
  const [products, s, open, order] = await Promise.all([
    listProducts({ path: o.path }),
    pricingSettings(),
    sql<Open[]>`
      select id, vendor, vendor_model_id as path, meter, when_settings as when, cost_usd::float8 as usd, vendor_cost_now_usd::float8 as before
        from public.media_prices where valid_to is null and (${o.path ?? null}::text is null or vendor_model_id = ${o.path ?? null})`,
    sql<(Check & { key: string })[]>`
      select vendor || ' ' || vendor_model_id as key, cost_check -> 'base' as base, coalesce(cost_check -> 'seen', '{}') as seen from public.media_vendor_models
       order by (cost_check ->> 'at') nulls first, vendor_model_id`,
  ])
  const rank = new Map(order.map((r, i) => [r.key, i]))
  const last = new Map(order.map((r) => [r.key, r]))
  const key = (m: VendorModel) => `${m.vendor} ${m.vendorModelId}`
  const models = products.flatMap((p) => p.models.map((model) => ({ model, type: p.type }))).sort((a, b) => rank.get(key(a.model))! - rank.get(key(b.model))!)
  const out = { models: 0, compared: 0, up: 0, leftOver: 0 }

  await Promise.all(
    Object.values(vendors).map(async (vendor) => {
      const mine = models.filter((m) => m.model.vendor === vendor.name)
      // Whole models per call, so a model is either checked or left for the next run.
      while (mine.length) {
        if (Date.now() > deadline) {
          out.leftOver += mine.length
          return
        }
        const batch: { model: VendorModel; asks: Ask[] }[] = []
        let size = 0
        while (mine.length && (size === 0 || size < vendor.estimates.perCall)) {
          const { model, type } = mine.shift()!
          const asks = open
            .filter((l) => l.vendor === model.vendor && l.path === model.vendorModelId)
            .flatMap((line): Ask[] => {
              const x = probe(model, type, line as unknown as PriceLine, s)
              return x && x.costUsd > 0 ? [{ model, line, args: sampleBody(model, x.body), ours: x.costUsd }] : []
            })
          batch.push({ model, asks })
          size += asks.length
        }
        const flat = batch.flatMap((b) => b.asks)
        const costs: Awaited<ReturnType<typeof vendor.estimateCost>> = []
        for (let i = 0; i < flat.length; i += vendor.estimates.perCall) {
          costs.push(...(await vendor.estimateCost(flat.slice(i, i + vendor.estimates.perCall).map((a) => ({ model: a.model.vendorModelId, args: a.args })))))
          if (vendor.estimates.pauseMs) await new Promise((r) => setTimeout(r, pauses.ms ?? vendor.estimates.pauseMs))
        }
        for (const { model, asks } of batch) {
          const answers = asks.flatMap((a) => {
            const c = costs[flat.indexOf(a)]
            return c ? [{ ...a, cost: c }] : []
          })
          const before = last.get(key(model))!
          const seen = { ...before.seen }
          for (const a of answers) seen[lineKey(a.line)] = await saveLine(a, seen[lineKey(a.line)], out)
          await saveModel(model, answers.length ? null : ((await vendor.basePrice?.(model.vendorModelId)) ?? null), { base: before.base, seen }, answers.length > 0)
          out.models += 1
        }
      }
    })
  )
  return out
}

/** Tests only: no waiting between calls. */
export const pauses: { ms?: number } = {}

async function saveLine(a: Ask & { cost: { listUsd: number; percentDiscount: number | null } }, was: Seen[string] | undefined, out: { compared: number; up: number }): Promise<Seen[string]> {
  const now = Number(((a.line.usd * a.cost.listUsd) / a.ours).toPrecision(6))
  const up = isHigher(a.cost.listUsd, a.ours)
  await sql`
    update public.media_prices set vendor_cost_now_usd = ${up || isHigher(a.ours, a.cost.listUsd) ? now : a.line.usd}, vendor_discount_percent = ${a.cost.percentDiscount}, vendor_checked_at = now()
     where id = ${a.line.id} and valid_to is null
  `
  out.compared += 1
  const off = a.cost.percentDiscount
  const at = new Date().toISOString()
  const seen: Seen[string] = {
    ...(off ? { off, sale: was?.off === off ? was.sale : at } : {}),
    ...(up ? { usd: now, up: was?.usd && Math.abs(was.usd - now) <= now * 0.005 ? was.up : at } : {}),
  }
  if (!up) return seen
  out.up += 1
  // Once per rise, not every 6 hours for as long as it stays up.
  if (a.line.before !== null && now <= a.line.before * 1.005) return seen
  const settings = Object.entries(a.line.when).map(([k, v]) => `${k} ${v}`).join(', ')
  await sendOpsAlert(
    { severity: 'HIGH', condition: 'media-vendor-cost-up', id: a.line.id, text: `a vendor cost went up by ${((a.cost.listUsd / a.ours - 1) * 100).toFixed(1)}%: ${a.model.modelId}${settings ? ` (${settings})` : ''}. See AI models in the admin page.` },
    { nowMs: Date.now(), store: alertStore(sql) }
  )
  return seen
}

/** A model with no free estimate keeps its base price, and the first one we saw, to show a change. */
async function saveModel(m: VendorModel, now: { usd: number; unit: string } | null, { base: before, seen }: Check, estimated: boolean) {
  const base = now ? { ...now, first_usd: before?.unit === now.unit ? before.first_usd : now.usd } : before
  await sql`
    update public.media_vendor_models set cost_check = ${sql.json({ at: new Date().toISOString(), estimated, base: estimated ? null : base, seen } as never)}
     where vendor = ${m.vendor} and vendor_model_id = ${m.vendorModelId}
  `
  if (!estimated && now && before && before.unit === now.unit && isHigher(now.usd, before.usd)) {
    await sendOpsAlert(
      { severity: 'INFO', condition: 'media-vendor-base-price-up', id: `${m.modelId}-${m.job}`, text: `the base price of ${m.modelId} (${m.job}) went up. It has no free estimate, so compare it with the vendor's page. The end of a sale can look the same.` },
      { nowMs: Date.now(), store: alertStore(sql) }
    )
  }
}
