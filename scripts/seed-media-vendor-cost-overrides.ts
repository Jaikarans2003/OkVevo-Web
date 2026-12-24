/**
 * Seed media_vendor_cost_overrides from "OkVevo model prices to fill.xlsx"
 * (plan r6 Decision 20). Manual costs are used only when a live estimate
 * fails. Every cost is one reference job per tier: 1 image, or 5 s of video.
 *
 *   cd OkVevo-Web
 *   npx tsx scripts/seed-media-vendor-cost-overrides.ts [--file <xlsx>] [--fal-costs <json>]          # dry-run
 *   npx tsx scripts/seed-media-vendor-cost-overrides.ts [--file <xlsx>] [--fal-costs <json>] --apply  # write
 *
 * A price that is not a plain sheet row (hand edit, or a sheet row with a " | " correction
 * note) is kept and listed as a warning. Add --replace-corrections to overwrite them.
 *
 * Both files are private vendor costs and stay outside git (default: ~/Downloads).
 * DATABASE_URL picks the target (local Supabase when unset). Staging first.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import postgres from 'postgres'

const BATCH = 'sheet-2026-12-18'
const REFERENCE_SECONDS = 5
const HAPPY_WAN_SALE = { pct: 50, endsAt: '2027-01-14T00:00:00Z' }

// `layer`: one output layer (layered image models); the quote multiplies by num_layers.
type Unit = 'second' | 'image' | 'layer' | 'request'
type FalCost = { unit: Unit; tiers: Record<string, number> }

// Fal per-unit costs live in a private JSON beside the sheet ("OkVevo fal costs.json",
// never in git), transcribed from the sheet's pasted Fal text. Video-in + video-out models
// store in+out per second (reference job = 5 s in + 5 s out). Rows are not prices until
// Karan approves them with the vendor page (screenshot_url).
export function loadFalCosts(file: string): Record<string, FalCost> {
  const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!raw || typeof raw !== 'object') throw new Error(`fal costs: ${file} is not an object`)
  for (const [model, cost] of Object.entries(raw as Record<string, FalCost>)) {
    const tiers = Object.values(cost?.tiers ?? {})
    if (!['second', 'image', 'layer', 'request'].includes(cost?.unit) || !tiers.length || tiers.some((v) => !(Number(v) > 0))) {
      throw new Error(`fal costs: bad entry for ${model}`)
    }
  }
  return raw as Record<string, FalCost>
}


export type SeedRow = {
  vendor: 'fal' | 'higgsfield'
  model_path: string
  tier_key: string
  cost_usd: number
  source: 'manual'
  unit: Unit
  note: string
  sheet_row: number
}

export function tierKey(resolution: string | null): string {
  return resolution ? `resolution=${resolution.toLowerCase()}` : 'default'
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6
}

function referenceCost(unit: Unit | 'sec', perUnit: number): number {
  return round6(unit === 'second' || unit === 'sec' ? perUnit * REFERENCE_SECONDS : perUnit)
}

function falRows(falCosts: Record<string, FalCost>, rowNum: number, modelPath: string, text: string): SeedRow[] {
  const cost = falCosts[modelPath]
  if (!cost) return []
  const note = `${BATCH} row ${rowNum}: ${text}${cost.unit === 'layer' ? ' (per layer)' : ''}`
  const entries = Object.entries(cost.tiers)
  const rows = entries.map(([tier, perUnit]) => ({
    vendor: 'fal' as const,
    model_path: modelPath,
    tier_key: tier === 'default' ? 'default' : tierKey(tier),
    cost_usd: referenceCost(cost.unit, perUnit),
    source: 'manual' as const,
    unit: cost.unit,
    note,
    sheet_row: rowNum,
  }))
  return rows
}

const HF_PRICE =
  /^\$([\d.]+)(?:\s*–\s*\$([\d.]+))?\s*\/\s*(sec|image|request)(?:\s*·\s*(\d+[pk])(?:\s*–\s*(\d+[pk]))?)?/i

/** Higgsfield console line → exact tiers only: a range gives its two end prices; nothing is averaged or guessed. */
export function hfRows(rowNum: number, modelPath: string, text: string): SeedRow[] {
  const m = HF_PRICE.exec(text.trim())
  if (!m) return []
  const low = Number(m[1])
  const high = m[2] ? Number(m[2]) : low
  const unit = m[3].toLowerCase() as 'sec' | 'image' | 'request'
  const resLow = m[4]?.toLowerCase() ?? null
  const resHigh = m[5]?.toLowerCase() ?? null
  const isRange = high !== low
  const note = `${BATCH} row ${rowNum}: ${text}`
  const row = (tier: string, perUnit: number): SeedRow => ({
    vendor: 'higgsfield',
    model_path: modelPath,
    tier_key: tier,
    cost_usd: referenceCost(unit, perUnit),
    source: 'manual',
    unit: unit === 'sec' ? 'second' : unit,
    note,
    sheet_row: rowNum,
  })
  if (resLow && resHigh) return [row(tierKey(resLow), low), row(tierKey(resHigh), high)]
  if (isRange) return []
  return [row(tierKey(resLow), low)]
}

export function readXlsxRows(file: string): Map<number, Record<string, string>> {
  const unzip = (entry: string) =>
    execFileSync('unzip', ['-p', file, entry], { maxBuffer: 64 * 1024 * 1024 }).toString('utf8')
  const decode = (s: string) =>
    s
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&')
  const shared: string[] = []
  try {
    for (const si of unzip('xl/sharedStrings.xml').match(/<si>[\s\S]*?<\/si>/g) ?? []) {
      shared.push(decode((si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, '')).join('')))
    }
  } catch {
    // workbook with inline strings only
  }
  const rows = new Map<number, Record<string, string>>()
  for (const c of unzip('xl/worksheets/sheet1.xml').match(/<c [^>]*?(?:\/>|>[\s\S]*?<\/c>)/g) ?? []) {
    const ref = /r="([A-Z]+)(\d+)"/.exec(c)
    if (!ref) continue
    const type = /t="(\w+)"/.exec(c)?.[1]
    let value = ''
    if (type === 's') value = shared[Number(/<v>(\d+)<\/v>/.exec(c)?.[1] ?? -1)] ?? ''
    else if (type === 'inlineStr') value = decode((c.match(/<t[^>]*>([\s\S]*?)<\/t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, '')).join(''))
    else value = decode(/<v>([\s\S]*?)<\/v>/.exec(c)?.[1] ?? '')
    const rowNum = Number(ref[2])
    rows.set(rowNum, { ...(rows.get(rowNum) ?? {}), [ref[1]]: value })
  }
  return rows
}

export function planSeed(
  rows: Map<number, Record<string, string>>,
  falCosts: Record<string, FalCost>
): {
  seed: SeedRow[]
  hidden: { row: number; path: string; reason: string }[]
  liveOnly: { row: number; path: string }[]
} {
  const seed: SeedRow[] = []
  const hidden: { row: number; path: string; reason: string }[] = []
  const liveOnly: { row: number; path: string }[] = []
  for (const [rowNum, cells] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
    if (rowNum < 5) continue
    const endpoint = (cells.D ?? '').trim()
    const text = (cells.B ?? '').trim()
    if (!endpoint) continue
    if (!text) {
      hidden.push({ row: rowNum, path: endpoint, reason: 'blank' })
      continue
    }
    if (/not hosting/i.test(text)) {
      hidden.push({ row: rowNum, path: endpoint, reason: 'fal_not_hosting' })
      continue
    }
    if (endpoint.startsWith('hf:')) {
      const modelPath = endpoint.slice(3)
      const out = hfRows(rowNum, modelPath, text)
      if (out.length) seed.push(...out)
      else hidden.push({ row: rowNum, path: modelPath, reason: 'no_price_on_console' })
      continue
    }
    const out = falRows(falCosts, rowNum, endpoint, text)
    if (out.length) seed.push(...out)
    else liveOnly.push({ row: rowNum, path: endpoint })
  }
  return { seed, hidden, liveOnly }
}

type ExistingRow = { vendor: string; model_path: string; tier_key: string; cost_usd: string; source: string; note: string | null }

/** Plain sheet rows only: corrections append " | <reason>" to the sheet note. */
export function isPlainSheetNote(note: string | null): boolean {
  return !!note?.startsWith('sheet-') && !note.includes(' | ')
}

/** Rows to write, and corrections the sheet would overwrite (kept unless replaceCorrections). */
export function planWrites(seed: SeedRow[], existing: ExistingRow[], replaceCorrections = false) {
  const current = new Map(existing.map((r) => [`${r.vendor}|${r.model_path}|${r.tier_key}`, r]))
  const differs = (r: SeedRow, e: ExistingRow) => Number(e.cost_usd) !== r.cost_usd || e.source !== r.source
  const corrections: Array<{ row: SeedRow; current: ExistingRow }> = []
  const todo = seed.filter((r) => {
    const e = current.get(`${r.vendor}|${r.model_path}|${r.tier_key}`)
    if (!e) return true
    if (!differs(r, e)) return false
    if (isPlainSheetNote(e.note)) return true
    corrections.push({ row: r, current: e })
    return replaceCorrections
  })
  return { todo, corrections }
}

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main() {
  const apply = process.argv.includes('--apply')
  const file = argValue('--file') ?? path.join(os.homedir(), 'Downloads', 'OkVevo model prices to fill.xlsx')
  const falCostsFile = argValue('--fal-costs') ?? path.join(path.dirname(file), 'OkVevo fal costs.json')
  const { seed, hidden, liveOnly } = planSeed(readXlsxRows(file), loadFalCosts(falCostsFile))
  const url = process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
  const local = url.includes('127.0.0.1') || url.includes('localhost')
  const sql = postgres(url, { prepare: false, ssl: local ? false : 'require', max: 1 })
  try {
    const replaceCorrections = process.argv.includes('--replace-corrections')
    const existing = await sql<ExistingRow[]>`
      select vendor, model_path, tier_key, cost_usd, source, note
        from public.media_vendor_cost_overrides
       where valid_to is null
    `
    const { todo, corrections } = planWrites(seed, existing, replaceCorrections)
    const happyWan = seed.filter((r) => r.vendor === 'fal' && r.model_path.startsWith('alibaba/happy-wan/'))

    console.log(
      JSON.stringify(
        {
          mode: apply ? 'apply' : 'dry-run',
          target: local ? 'local' : 'remote',
          rows_planned: seed.length,
          rows_to_write: todo.length,
          manual: seed.length,
          happy_wan_honoured_tiers: happyWan.length,
          corrections_found: corrections.length,
          corrections: replaceCorrections ? 'REPLACED by sheet' : 'kept',
          hidden,
          live_estimate_only: liveOnly,
        },
        null,
        2
      )
    )
    for (const r of todo) {
      console.log(`${r.vendor}\t${r.model_path}\t${r.tier_key}\t$${r.cost_usd}\t${r.source}\trow ${r.sheet_row}`)
    }
    for (const { row: r, current: e } of corrections) {
      console.warn(
        `WARNING ${replaceCorrections ? 'replacing' : 'kept'} correction $${Number(e.cost_usd)} (sheet says $${r.cost_usd})\t` +
          `${r.vendor}\t${r.model_path}\t${r.tier_key}\trow ${r.sheet_row}`
      )
    }
    if (!apply) return

    await sql.begin(async (tx) => {
      for (const r of todo) {
        await tx`
          insert into public.media_vendor_cost_overrides (vendor, model_path, tier_key, cost_usd, source, unit, note)
          values (${r.vendor}, ${r.model_path}, ${r.tier_key}, ${r.cost_usd}, ${r.source}, ${r.unit}, ${r.note})
        `
      }
      for (const r of happyWan) {
        const done = await tx`
          select 1 from public.media_vendor_cost_history
           where vendor = 'fal' and model_path = ${r.model_path} and tier_key = ${r.tier_key}
             and honour_vendor_sale_end and vendor_sale_ends_at = ${HAPPY_WAN_SALE.endsAt}::timestamptz
        `
        if (done.length) continue
        await tx`
          insert into public.media_vendor_cost_history (
            vendor, model_path, tier_key, list_cost_usd, cost_usd, vendor_discount_pct,
            vendor_sale, source, vendor_sale_ends_at, honour_vendor_sale_end, valid_from
          ) values (
            'fal', ${r.model_path}, ${r.tier_key}, ${r.cost_usd},
            ${round6(r.cost_usd * (1 - HAPPY_WAN_SALE.pct / 100))}, ${HAPPY_WAN_SALE.pct},
            true, 'manual', ${HAPPY_WAN_SALE.endsAt}::timestamptz, true, clock_timestamp()
          )
        `
      }
    })
    console.log(`applied ${todo.length} overrides + HappyWan honoured sale rows`)
  } finally {
    await sql.end()
  }
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith('seed-media-vendor-cost-overrides')) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : 'seed failed')
    process.exit(1)
  })
}
