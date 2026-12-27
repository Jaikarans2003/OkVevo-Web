/**
 * Loads Karan's price data into the price table (media_models, media_vendor_models, media_prices).
 * docs/ADD-A-MODEL.md explains the data file and the steps.
 *
 *   npx tsx scripts/media-price-load.ts <models.json>                      # check and print the table
 *   npx tsx scripts/media-price-load.ts <models.json> --model <path>       # one vendor model only
 *   npx tsx scripts/media-price-load.ts <models.json> --ask-vendor         # also compare with the vendor's free estimate
 *   npx tsx scripts/media-price-load.ts <models.json> --apply              # write, local database only
 *                                                                          # models that left the file are closed; a cost typed in /admin stays
 *   npx tsx scripts/media-price-load.ts <models.json> --apply --not-local  # write to DATABASE_URL (needs Karan's yes)
 *
 * The data file holds private vendor prices and stays outside git. So does this output.
 * --schemas <folder> reads and keeps the vendors' settings lists there, so a second run is quick.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { sql } from '../src/lib/db/client'
import { isLocalDatabaseUrl } from '../src/lib/db/localOnly'
import { withTx } from '../src/lib/db/tx'
import { readFalInputSchema } from '../src/lib/fal/catalogEligibility'
import { fieldValues } from '../src/lib/media/canonical'
import { findHiggsfieldEntry, higgsfieldRouteSchema } from '../src/lib/media/higgsfieldMap'
import { exampleOf, linesOf, offeredSchema, priceGaps, type LoadEntry, type LoadFile } from '../src/lib/media/priceLoad'
import { modesOf, type VendorModel } from '../src/lib/media/products'
import { vendorBody } from '../src/lib/media/rowPrice'
import { SAMPLE_MEDIA } from '../src/lib/media/higgsfieldMap'
import { vendors } from '../src/lib/media/vendors'

type Json = Record<string, unknown>
type Loaded = { e: LoadEntry; model: VendorModel; example: ReturnType<typeof exampleOf> }

const args = process.argv.slice(2)
const flag = (f: string) => args.includes(f)
const option = (f: string) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined)
const SETTINGS = { creditsPerUsd: 1000, markup: 2 }
const usd = (n: number) => `$${Number(n.toPrecision(6))}`

/** The vendor's own settings list. */
async function vendorSchema(e: LoadEntry): Promise<Json> {
  const dir = option('--schemas')
  const kept = dir && path.join(dir, `${e.vendor}__${e.path.replaceAll('/', '__')}.json`)
  if (kept && existsSync(kept)) return JSON.parse(readFileSync(kept, 'utf8')) as Json
  const entry = e.vendor === 'fal' ? null : findHiggsfieldEntry(e.path)
  const json = e.vendor === 'fal' ? (await readFalInputSchema(e.path))?.json_schema : entry ? higgsfieldRouteSchema(entry)?.json_schema : undefined
  // Not in the stored list: the data file must describe the model itself.
  if (!json && !e.properties) throw new Error('the vendor lists no settings for this path')
  if (kept && json) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(kept, JSON.stringify(json))
  }
  return json ?? { properties: {} }
}

const limits = (schema: Json) =>
  Object.entries(schema.properties as Record<string, Json>)
    .filter(([f]) => !/prompt|seed/.test(f))
    .map(([f, p]) => {
      const values = fieldValues(schema, f)
      const range = p.minimum != null || p.maximum != null ? `${p.minimum ?? ''}..${p.maximum ?? ''}` : ''
      const list = values.length > 12 ? `${values.slice(0, 6).join('/')}/… (${values.length})` : values.join('/')
      const must = (schema.required as string[]).includes(f) ? '!' : ''
      return `${f}${must}=${list || range || (p.maxItems ? `up to ${p.maxItems}` : 'any')}${p.default != null ? ` [${JSON.stringify(p.default)}]` : ''}`
    })
    .join('; ')

/** The vendor's list price now for the everyday request (before any discount), or null when it gives none. */
async function vendorNow(l: Loaded): Promise<number | null> {
  const real = JSON.parse(JSON.stringify(vendorBody(l.example.body, l.model.send)).replaceAll(/https:\/\/x\/[a-z.0-9]+\.(png|mp4)/g, (_, x: string) => (x === 'mp4' ? SAMPLE_MEDIA.video : SAMPLE_MEDIA.image))) as Json
  const [cost] = await vendors[l.e.vendor].estimateCost([{ model: l.e.path, args: real }])
  return cost?.listUsd ?? null
}

/** `full`: the whole data file, so a vendor model that is no longer in it is not sold any more. */
async function write(file: LoadFile, all: Loaded[], full: boolean) {
  if (!isLocalDatabaseUrl(process.env.DATABASE_URL) && !flag('--not-local')) throw new Error('DATABASE_URL is not a local database. Staging and production need Karan’s yes and --not-local.')
  let added = 0
  let closed = 0
  const notes: string[] = []
  await withTx(async (tx) => {
    for (const id of new Set(all.map((l) => l.e.product))) {
      const p = file.products[id]!
      const modes = [...new Set(all.filter((l) => l.e.product === id).flatMap((l) => modesOf(p.type, l.model)))]
      const [old] = await tx`select 1 from public.media_model_routes where model_id = ${id}`
      if (old) throw new Error(`${id} is a model of the old hourly list; choose another product id`)
      await tx`
        insert into public.media_models (id, display_name, description, type, kind, modes, status, hidden_reason)
        values (${id}, ${p.name}, ${p.description}, ${p.type}, 'model', ${modes}, 'hidden', 'price_table')
        on conflict (id) do update set display_name = excluded.display_name, description = excluded.description, type = excluded.type,
          modes = excluded.modes, updated_at = now()
      `
    }
    for (const { e, model, example } of all) {
      await tx`
        insert into public.media_vendor_models (vendor, vendor_model_id, model_id, job, input_schema, send, measure, example, always_ask)
        values (${e.vendor}, ${e.path}, ${e.product}, ${e.job}, ${tx.json(model.schema as never)}, ${tx.json(model.send as never)},
                ${tx.json(model.measure as never)}, ${tx.json({ settings: example.settings, usage: example.usage } as never)}, ${model.alwaysAsk})
        on conflict (vendor, vendor_model_id) do update set model_id = excluded.model_id, job = excluded.job, input_schema = excluded.input_schema,
          send = excluded.send, measure = excluded.measure, example = excluded.example, always_ask = excluded.always_ask, updated_at = now()
      `
      const keep: string[] = []
      for (const l of model.lines) {
        // The same line stays open; a changed one closes the old line and keeps Karan's campaign on it.
        // A cost that was typed in /admin (it differs from the last loaded one) is never overwritten.
        const [same] = await tx<{ id: string; same: boolean; cost: string; by: string; loaded: string | null; campaign_credits: string | null; campaign_ends_at: Date | null }[]>`
          select id, campaign_credits, campaign_ends_at, cost_usd::text as cost, changed_by as by,
                 (select b.cost_usd::text from public.media_prices b where b.vendor = p.vendor and b.vendor_model_id = p.vendor_model_id and b.meter = p.meter
                     and b.when_settings = p.when_settings and b.changed_by = 'price load' order by b.valid_from desc limit 1) as loaded,
                 cost_usd = ${l.usd} and per = ${l.per} and round_up = ${l.roundUp!} and included = ${l.included!} and min_units = ${l.min!} as same
            from public.media_prices p
           where valid_to is null and vendor = ${e.vendor} and vendor_model_id = ${e.path} and meter = ${l.meter} and when_settings = ${tx.json(l.when)}
        `
        const typed = same && same.by !== 'price load' && Number(same.cost) !== Number(same.loaded)
        if (same && (same.same || typed)) {
          keep.push(same.id)
          if (!same.same) notes.push(`kept ${usd(Number(same.cost))}, typed in /admin by ${same.by}; the file says ${usd(l.usd)}: ${e.path} ${l.meter} ${JSON.stringify(l.when)}`)
          continue
        }
        const [row] = await tx<{ id: string }[]>`
          insert into public.media_prices (vendor, vendor_model_id, meter, when_settings, cost_usd, per, round_up, included, min_units,
                                           campaign_credits, campaign_ends_at, source_text, changed_by)
          values (${e.vendor}, ${e.path}, ${l.meter}, ${tx.json(l.when)}, ${l.usd}, ${l.per}, ${l.roundUp!}, ${l.included!}, ${l.min!},
                  ${same?.campaign_credits ?? l.campaignCredits ?? null}, ${same?.campaign_ends_at ?? null}, ${e.source ?? ''}, 'price load')
          returning id
        `
        keep.push(row!.id)
        added += 1
      }
      const gone = await tx`
        update public.media_prices set valid_to = now()
         where valid_to is null and vendor = ${e.vendor} and vendor_model_id = ${e.path} and not (id = any(${keep}))
        returning 1
      `
      closed += gone.length
    }
    if (full) {
      const left = await tx<{ path: string }[]>`
        update public.media_prices set valid_to = now()
         where valid_to is null and not (vendor || ' ' || vendor_model_id = any(${all.map((l) => `${l.e.vendor} ${l.e.path}`)}))
        returning vendor_model_id as path
      `
      closed += left.length
      for (const path of new Set(left.map((r) => r.path))) notes.push(`no longer in the file, not sold any more: ${path}`)
    }
  })
  for (const n of notes) console.log(n)
  console.log(`written: ${all.length} vendor models, ${added} new price lines, ${closed} lines closed`)
}

async function main() {
  const source = args[0]
  if (!source || source.startsWith('--')) throw new Error('usage: media-price-load.ts <models.json> [--model <path>] [--ask-vendor] [--apply [--not-local]]')
  const file = JSON.parse(readFileSync(source, 'utf8')) as LoadFile
  const only = option('--model')
  const entries = file.models.filter((e) => !only || e.path === only)
  if (!entries.length) throw new Error('no such vendor model in the data file')

  const all: Loaded[] = []
  const problems: string[] = []
  // Ten at a time: the vendor's settings lists are small public pages.
  for (let i = 0; i < entries.length; i += 10) {
    await Promise.all(
      entries.slice(i, i + 10).map(async (e) => {
        try {
          const product = file.products[e.product]
          if (!product) throw new Error(`unknown product ${e.product}`)
          const vendor = await vendorSchema(e)
          const schema = offeredSchema(vendor, e, product.type)
          problems.push(...priceGaps(e, vendor, schema).map((g) => `${e.path}: ${g}`))
          const model: VendorModel = {
            vendor: e.vendor, vendorModelId: e.path, modelId: e.product, job: e.job, schema, send: e.send ?? {}, measure: e.measure ?? {}, example: {}, alwaysAsk: e.always_ask ?? false, lines: linesOf(e),
          }
          all.push({ e, model, example: exampleOf(model, product.type, SETTINGS) })
        } catch (err) {
          problems.push(`${e.path}: ${(err as Error).message}`)
        }
      })
    )
  }
  const order = new Map(entries.map((e, i) => [e, i]))
  all.sort((a, b) => order.get(a.e)! - order.get(b.e)!)

  for (const l of all) {
    console.log(`\n${l.e.product} · ${l.e.job} · ${l.e.vendor} ${l.e.path}`)
    console.log(`  settings: ${limits(l.model.schema)}`)
    for (const p of l.e.prices) console.log(`  $${p.usd} per ${p.per} ${p.meter} ${Object.entries(p.when).map(([k, v]) => `${k}=${v}`).join(' ')}`)
    const { costUsd, credits } = l.example
    console.log(`  everyday example ${JSON.stringify(l.example.settings)}: our cost ${usd(costUsd)}, we charge ${credits} credits`)
    if (flag('--ask-vendor')) {
      const now = await vendorNow(l)
      const should = Math.ceil((now ?? costUsd) * SETTINGS.creditsPerUsd * SETTINGS.markup - 1e-6)
      console.log('  your price | vendor says now | difference | what we should charge')
      console.log(`  ${usd(costUsd)} | ${now === null ? 'no free estimate, the first real bill decides | –' : `${usd(now)} | ${((now / costUsd - 1) * 100).toFixed(2)}%`} | ${should} credits`)
      if (l.e.vendor === 'fal') await new Promise((r) => setTimeout(r, 4_000))
    }
  }
  console.log(`\n${all.length} vendor models, ${new Set(all.map((l) => l.e.product)).size} products, ${all.reduce((n, l) => n + l.e.prices.length, 0)} price lines`)
  if (problems.length) {
    console.log(`\n${problems.length} problems, nothing written:\n  ${problems.join('\n  ')}`)
    process.exitCode = 1
  } else if (!flag('--apply')) console.log('checked, nothing written (add --apply)')
  else {
    await write(file, all, !only)
    await sql.end({ timeout: 5 })
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'price load failed')
  process.exit(1)
})
