/** Tests only: a product of the price table, with invented prices. */
import type postgres from 'postgres'

import type { PriceLine } from './priceJob'
import type { Job, Send } from './products'
import type { Measure } from './usage'

export type SeedModel = {
  vendor: string
  path: string
  job?: Job
  properties?: Record<string, unknown>
  required?: string[]
  measure?: Measure
  send?: Send
  alwaysAsk?: boolean
  lines: Array<Pick<PriceLine, 'meter' | 'usd'> & Partial<PriceLine>>
}

export async function seedProduct(sql: postgres.Sql, id: string, models: SeedModel[], type: 'image' | 'video' = 'video'): Promise<string> {
  await sql`
    insert into public.media_models (id, display_name, type, kind, status, hidden_reason) values (${id}, ${id}, ${type}, 'model', 'hidden', 'price_table')
  `
  for (const m of models) {
    const schema = { type: 'object', properties: { prompt: { type: 'string' }, ...m.properties }, required: m.required ?? [], additionalProperties: false }
    await sql`
      insert into public.media_vendor_models (vendor, vendor_model_id, model_id, job, input_schema, send, measure, always_ask)
      values (${m.vendor}, ${m.path}, ${id}, ${m.job ?? 'text'}, ${sql.json(schema as never)}, ${sql.json((m.send ?? {}) as never)}, ${sql.json((m.measure ?? {}) as never)}, ${m.alwaysAsk ?? false})
    `
    for (const l of m.lines) await seedPrice(sql, m, l)
  }
  return id
}

/** A new price line; an open one for the same settings is closed by the database. */
export async function seedPrice(sql: postgres.Sql, m: Pick<SeedModel, 'vendor' | 'path'>, l: SeedModel['lines'][number], campaignEnds: Date | null = null) {
  await sql`
    insert into public.media_prices (vendor, vendor_model_id, meter, when_settings, cost_usd, per, round_up, included, min_units, campaign_credits, campaign_ends_at, changed_by)
    values (${m.vendor}, ${m.path}, ${l.meter}, ${sql.json(l.when ?? {})}, ${l.usd}, ${l.per ?? 1}, ${l.roundUp ?? false}, ${l.included ?? 0}, ${l.min ?? 0}, ${l.campaignCredits ?? null}, ${campaignEnds}, 'test')
  `
}
