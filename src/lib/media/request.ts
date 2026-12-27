/**
 * One OkVevo media request for quote and submit (addendum 3 A, addendum 4 A).
 * Spellings with one meaning that cannot change the price become one value
 * ("8s" → 8, "16x9" → "16:9", "1080P" → "1080p"); anything else is a field problem.
 * The server never guesses settings from the prompt.
 */
import Ajv from 'ajv'

import { sql } from '@/lib/db/client'

import type { FieldProblem } from './errors'

const urls = { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 }
const url = { type: 'string', minLength: 1 }

export const MEDIA_REQUEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    prompt: { type: 'string' },
    negative_prompt: { type: 'string' },
    // Named shapes are the only non-ratio values in the vendor schemas (Happy Wan Prime, Seedance).
    aspect_ratio: { type: 'string', pattern: '^(\\d+(\\.\\d+)?:\\d+(\\.\\d+)?|auto|adaptive|uhd|dci)$' },
    resolution: { type: 'string', minLength: 1 },
    duration: { anyOf: [{ type: 'integer', minimum: 1 }, { const: 'auto' }] },
    num_outputs: { type: 'integer', minimum: 1 },
    seed: { type: 'integer' },
    generate_audio: { type: 'boolean' },
    output_format: { type: 'string', minLength: 1 },
    start_image: url,
    end_image: url,
    mask_image: url,
    image_refs: urls,
    video_refs: urls,
    audio_refs: urls,
    extra: { type: 'object' },
    // What to do with the files given, when the model can do more than one thing with them.
    job: { enum: ['text', 'picture', 'reference', 'edit', 'extend'] },
    // Our job id of a draft video this user made earlier.
    finish_draft: { type: 'string', minLength: 1 },
    run_id: { type: 'string' },
    client_ref: {},
    approved_credits: { type: 'integer', minimum: 0 },
  },
} as const

export const MEDIA_SETTING_KEYS = Object.keys(MEDIA_REQUEST_SCHEMA.properties).filter(
  (k) => !['run_id', 'client_ref', 'approved_credits', 'job', 'finish_draft'].includes(k)
)

const ASK: Record<string, string> = {
  prompt: 'What should it show?',
  duration: 'How long should it be?',
  aspect_ratio: 'Which shape should it be?',
  resolution: 'Which resolution should it be?',
  num_outputs: 'How many should I make?',
  generate_audio: 'Should it have sound?',
  start_image: 'Which photo should it start from?',
  end_image: 'Which photo should it end on?',
  mask_image: 'Which mask should I use?',
  image_refs: 'Which photos should I use?',
  video_refs: 'Which videos should I use?',
  audio_refs: 'Which audio should I use?',
  job: 'Should I edit it, continue it, or use it as a reference?',
}
export const askFor = (field: string) => ASK[field] ?? `What should ${field.replaceAll('_', ' ')} be?`

const ASPECT_WORDS: Record<string, string> = { landscape: '16:9', portrait: '9:16', square: '1:1' }
const BOOL_WORDS: Record<string, boolean> = { true: true, on: true, yes: true, false: false, off: false, no: false }

function spelling(key: string, v: unknown): unknown {
  const s = typeof v === 'string' ? v.trim() : null
  switch (key) {
    case 'duration': {
      const m = s?.match(/^(\d+)\s*(s|secs?|seconds?)?$/i)
      return m ? Number(m[1]) : s?.toLowerCase() === 'auto' ? 'auto' : v
    }
    case 'aspect_ratio': {
      if (s == null) return v
      const m = s.match(/^(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)$/i)
      return m ? `${m[1]}:${m[2]}` : (ASPECT_WORDS[s.toLowerCase()] ?? s.toLowerCase())
    }
    case 'resolution':
      return s == null ? v : s.toLowerCase()
    case 'generate_audio':
      return s != null && s.toLowerCase() in BOOL_WORDS ? BOOL_WORDS[s.toLowerCase()] : v
    case 'num_outputs':
    case 'seed':
      return s != null && /^-?\d+$/.test(s) ? Number(s) : v
    case 'image_refs':
    case 'video_refs':
    case 'audio_refs':
      return typeof v === 'string' ? [v.trim()] : v
    case 'start_image':
    case 'end_image':
    case 'mask_image':
      return Array.isArray(v) && v.length === 1 ? v[0] : v
    default:
      return v
  }
}

const validate = new Ajv({ allErrors: true, strict: false }).compile(MEDIA_REQUEST_SCHEMA)

export type MediaRequest = Record<string, unknown>

/** Client args → one OkVevo request, or every problem at once. `model` is not a setting. */
export function normalizeRequest(input: Record<string, unknown>): { request: MediaRequest } | { fields: FieldProblem[] } {
  const request: MediaRequest = {}
  for (const [k, v] of Object.entries(input)) {
    if (k === 'model' || v === undefined || v === null || v === '') continue
    request[k] = spelling(k, v)
  }
  if (validate(request)) return { request }
  const fields = new Map<string, FieldProblem>()
  for (const e of validate.errors ?? []) {
    const extraKey = (e.params as { additionalProperty?: string }).additionalProperty
    const field = extraKey ?? e.instancePath.split('/')[1] ?? ''
    if (!field || fields.has(field)) continue
    fields.set(
      field,
      extraKey
        ? { field, reason: 'not_supported', got: request[field], ask: `${field.replaceAll('_', ' ')} is not a setting. Put model options in extra.` }
        : { field, reason: 'not_allowed', got: input[field], ask: askFor(field) }
    )
  }
  return { fields: [...fields.values()] }
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    prev = row
  }
  return prev[b.length]!
}

// ponytail: edit distance over every active model per miss (~300); index if the catalog grows 10x.
export function nearestModels(query: string, models: Array<{ id: string; display_name: string }>, n = 5): string[] {
  const q = norm(query)
  return models
    .map((m) => ({ id: m.id, d: Math.min(distance(q, norm(m.id)), distance(q, norm(m.display_name))) }))
    .sort((a, b) => a.d - b.d || a.id.localeCompare(b.id))
    .slice(0, n)
    .map((m) => m.id)
}

/** Active model by id, a route's vendor id, or display name; else the nearest 5. */
export async function findModel(query: string): Promise<{ id: string } | { nearest: string[] }> {
  const q = query.trim()
  const [hit] = await sql<{ id: string }[]>`
    select m.id from public.media_models m
     where m.status = 'active' and m.type in ('image', 'video')
       and (
         m.id = ${q}
         or lower(m.display_name) = lower(${q})
         or exists (
           select 1 from public.media_model_routes r
            where r.model_id = m.id and r.available and r.vendor_model_id = ${q}
         )
       )
     order by (m.id = ${q}) desc, m.id
     limit 1
  `
  if (hit) return { id: hit.id }
  const models = await sql<{ id: string; display_name: string }[]>`
    select id, display_name from public.media_models where status = 'active' and type in ('image', 'video')
  `
  return { nearest: nearestModels(q, models) }
}
