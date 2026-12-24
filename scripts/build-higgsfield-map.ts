/**
 * Regenerate src/lib/media/higgsfield-map.json (plan B9, Decision 10).
 *
 * One entry per Higgsfield row of "OkVevo model prices to fill.xlsx" (Endpoint
 * column `hf:<path>`). Type = Higgsfield's own `output_type` (GET /models), so
 * video endpoints are never listed as images. Input schema = Higgsfield's
 * published JSON schema (docs llms-full.txt); for undocumented endpoints the
 * /estimate validator is asked for required fields one at a time. Estimates
 * only — nothing is generated or charged.
 *
 *   cd OkVevo-Web
 *   HF_API_KEY_ID=… HF_API_KEY_SECRET=… npx tsx scripts/build-higgsfield-map.ts [--file <xlsx>] [--check]
 *
 * --check: exit 1 when the committed map differs (no write).
 */
import { readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { higgsfieldAuthHeader } from '../src/lib/media/higgsfieldClient'
import {
  higgsfieldReferenceBody,
  type HiggsfieldJsonSchema,
  type HiggsfieldMapEntry,
} from '../src/lib/media/higgsfieldMap'
import { readXlsxRows } from './seed-media-vendor-cost-overrides'

const HF = 'https://api.higgsfield.ai'
const DOCS = 'https://docs.higgsfield.ai/llms-full.txt'
const MAP_FILE = path.join(process.cwd(), 'src', 'lib', 'media', 'higgsfield-map.json')

/** Higgsfield apps with their own input schema (not canonical text/image/video params). */
export function isWorkflow(restPath: string, vendorWorkflowFlag: boolean): boolean {
  return vendorWorkflowFlag || /^(higgsfield|marketing-studio)\//.test(restPath) || restPath === 'soul-id'
}

/** higgsfield-ai/soul/v2/standard → soul-v2-standard (vendor-neutral, same rule as Fal ids). */
export function canonicalId(restPath: string): string {
  return restPath
    .replace(/^higgsfield(-ai)?\//i, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
}

export function modesFor(restPath: string, type: 'image' | 'video'): string[] {
  const p = restPath.toLowerCase()
  if (type === 'image') return /\/edit|image-to-image/.test(p) ? ['edit'] : ['text_to_image']
  if (/text-to-video|cinema-studio/.test(p)) return ['text_to_video']
  if (/image-to-video|first-last-frame|image-reference|reference-to-video/.test(p)) return ['image_to_video']
  return ['video_to_video']
}

type DocPage = { schema: HiggsfieldJsonSchema | null }

export function parseDocs(txt: string): Map<string, DocPage> {
  const out = new Map<string, DocPage>()
  for (const page of txt.split(/\n(?=# [^\n]+\nSource: )/)) {
    const id = /Endpoint ID:\*\* `([^`]+)`/.exec(page)?.[1] ?? /Catalog ID:\*\* `([^`]+)`/.exec(page)?.[1]
    if (!id) continue
    const raw = /Complete JSON schema\n>\s*\n> ```json[^\n]*\n([\s\S]*?)> ```/.exec(page)?.[1]?.replace(/^> ?/gm, '')
    let schema: HiggsfieldJsonSchema | null = null
    try {
      schema = raw ? (JSON.parse(raw) as HiggsfieldJsonSchema) : null
    } catch {
      schema = null
    }
    out.set(id, { schema })
  }
  return out
}

async function estimate(restPath: string, body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${HF}/estimate/${restPath}`, {
    method: 'POST',
    headers: { Authorization: higgsfieldAuthHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  return { status: res.status, json: ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown> }
}

type Ask = (body: Record<string, unknown>) => Promise<{ status: number; json: Record<string, unknown> }>

const ANY_OF_MEDIA = ['image_url', 'image_urls', 'video_url', 'video_urls']

/**
 * Required fields the /estimate validator names, one per round (≤ 8 rounds). "Not valid under
 * any of the given schemas" means one of several media inputs is required: the first the
 * validator accepts is recorded.
 */
export async function probeRequired(
  restPath: string,
  ask: Ask = (body) => estimate(restPath, body)
): Promise<{ required: string[]; rejected: string | null }> {
  const required: string[] = []
  const body: Record<string, unknown> = {}
  const sampleOf = (field: string) => higgsfieldReferenceBody({ type: 'image', input_schema: { required: [field] } })?.body[field]
  for (let i = 0; i < 8; i++) {
    const r = await ask(body)
    if (r.status === 403) return { required, rejected: String(r.json.detail ?? 'forbidden') }
    const detail = String(r.json.detail ?? '')
    if (detail.includes('is not valid under any of the given schemas')) {
      for (const field of ANY_OF_MEDIA) {
        if ((await ask({ ...body, [field]: sampleOf(field) })).status === 200) {
          required.push(field)
          break
        }
      }
      break
    }
    const field = /'([a-z_]+)' is a required property/.exec(detail)?.[1]
    if (!field) break
    required.push(field)
    const sample = sampleOf(field)
    if (sample === undefined) break
    body[field] = sample
  }
  return { required, rejected: null }
}

type Props = NonNullable<HiggsfieldJsonSchema['properties']>

const PROBE_FIELDS = ['prompt', 'resolution', 'aspect_ratio', 'duration', 'batch_size', 'image_urls', 'generate_audio', 'quality']

/** HF error detail → property schema; null when the vendor ignored the field (unknown fields are accepted). */
export function propertyFromDetail(field: string, detail: string): Props[string] | null {
  if (!detail.startsWith(`${field}:`)) return null
  const oneOf = /is not one of \[(.*)\]/.exec(detail)?.[1]
  if (oneOf) {
    const values = [...oneOf.matchAll(/'([^']*)'|(-?\d+(?:\.\d+)?)/g)].map((m) => m[1] ?? Number(m[2]))
    return { type: values.every((v) => typeof v === 'number') ? 'integer' : 'string', enum: values }
  }
  const type = /is not of type '(\w+)'/.exec(detail)?.[1]
  return type ? { type } : null
}

/**
 * Optional fields the docs don't list (estimate-probed models): a junk value on a
 * real field is a 400 naming it; unknown fields pass. Finds e.g. genjutsu-light's resolution enum.
 */
async function probeOptional(restPath: string, base: Record<string, unknown>): Promise<Props> {
  const props: Props = {}
  for (const field of PROBE_FIELDS) {
    if (field in base) continue
    for (const junk of ['__probe__', 12345]) {
      const r = await estimate(restPath, { ...base, [field]: junk })
      const prop = r.status === 400 ? propertyFromDetail(field, String(r.json.detail ?? '')) : null
      if (prop) {
        props[field] = prop
        break
      }
    }
  }
  return props
}

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag)
  return i >= 0 ? process.argv[i + 1] : undefined
}

async function main() {
  const file = argValue('--file') ?? path.join(os.homedir(), 'Downloads', 'OkVevo model prices to fill.xlsx')
  const rows = readXlsxRows(file)
  const models = (await (
    await fetch(`${HF}/models?limit=500`, { headers: { Authorization: higgsfieldAuthHeader() } })
  ).json()) as { items: { slug: string; output_type: string; is_workflow: boolean }[] }
  const vendor = new Map(models.items.map((m) => [m.slug, m]))
  const docs = parseDocs(await (await fetch(DOCS)).text())
  const previous = JSON.parse(readFileSync(MAP_FILE, 'utf8')) as HiggsfieldMapEntry[]

  const entries: HiggsfieldMapEntry[] = []
  for (const [rowNum, cells] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
    const endpoint = (cells.D ?? '').trim()
    if (!endpoint.startsWith('hf:')) continue
    const restPath = endpoint.slice(3)
    const v = vendor.get(restPath)
    const doc = docs.get(restPath)
    let schema = doc?.schema ?? null
    let source: HiggsfieldMapEntry['schema_source'] = schema ? 'docs' : null
    let hidden: string | null = null
    if (!schema && restPath !== 'soul-id') {
      const probe = await probeRequired(restPath)
      if (probe.rejected) hidden = `vendor_rejects: ${probe.rejected}`
      else if (probe.required.length) {
        const base = higgsfieldReferenceBody({ type: 'image', input_schema: { required: probe.required } })?.body ?? {}
        schema = { required: probe.required, properties: await probeOptional(restPath, base) }
        source = 'estimate_probe'
      }
    }
    if (!v && !hidden) hidden = 'vendor_rejects: not in account catalog'
    const unit = /\/\s*(sec|image|request)/i.exec(cells.B ?? '')?.[1]?.toLowerCase()
    const type: 'image' | 'video' = v ? (v.output_type === 'video' ? 'video' : 'image') : unit === 'sec' ? 'video' : 'image'
    entries.push({
      mcp_id: canonicalId(restPath),
      rest_model_path: restPath,
      kind: isWorkflow(restPath, v?.is_workflow === true) ? 'workflow' : 'model',
      type,
      modes: modesFor(restPath, type),
      display_name: (cells.A ?? restPath).replace(/^Higgsfield\s*·\s*/i, '').trim(),
      sheet_row: rowNum,
      input_schema: restPath === 'soul-id' ? SOUL_ID_SCHEMA : schema,
      schema_source: restPath === 'soul-id' ? 'docs' : source,
      hidden_reason: hidden,
      verified_at: previous.find((p) => p.rest_model_path === restPath)?.verified_at ?? null,
    })
  }
  // Keep earlier verified entries that the sheet does not list (e.g. Soul Cinema).
  for (const p of previous) {
    if (p.rest_model_path && !entries.some((e) => e.rest_model_path === p.rest_model_path) && vendor.has(p.rest_model_path)) {
      const v = vendor.get(p.rest_model_path)!
      const type = v.output_type === 'video' ? 'video' : 'image'
      entries.push({
        mcp_id: p.mcp_id,
        rest_model_path: p.rest_model_path,
        kind: 'model',
        type,
        modes: modesFor(p.rest_model_path, type),
        display_name: p.display_name ?? p.mcp_id.replace(/-/g, ' '),
        sheet_row: null,
        input_schema: docs.get(p.rest_model_path)?.schema ?? null,
        schema_source: docs.get(p.rest_model_path)?.schema ? 'docs' : null,
        hidden_reason: null,
        verified_at: p.verified_at,
      })
    }
  }

  const json = `${JSON.stringify(entries, null, 2)}\n`
  for (const e of entries) {
    console.log([e.sheet_row ?? '-', e.mcp_id, e.type, e.kind, e.schema_source ?? 'no-schema', e.hidden_reason ?? 'ok'].join('\t'))
  }
  if (process.argv.includes('--check')) {
    if (readFileSync(MAP_FILE, 'utf8') !== json) {
      console.error('higgsfield-map.json is stale — run scripts/build-higgsfield-map.ts')
      process.exit(1)
    }
    return
  }
  writeFileSync(MAP_FILE, json)
  console.log(`wrote ${entries.length} entries`)
}

/**
 * Soul ID facade: the gateway turns `image_urls` into Higgsfield's
 * `input_images` objects (higgsfieldClient.submitHiggsfield), so the desktop
 * sends the same image_refs as every other model.
 */
const SOUL_ID_SCHEMA: HiggsfieldJsonSchema = {
  required: ['name', 'image_urls'],
  properties: {
    name: { type: 'string' },
    model_version: { type: 'string', enum: ['v1', 'v2', 'cinema'], default: 'v1' },
    image_urls: { type: 'array' },
  },
}

if (process.argv[1] && path.basename(process.argv[1]).startsWith('build-higgsfield-map')) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : 'build failed')
    process.exit(1)
  })
}
