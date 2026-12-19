/**
 * B4 canonical request → one route's vendor body. Canonical params map onto
 * the route's declared input fields (media_model_routes.vendor_input_schema);
 * `extra` carries vendor-specific options and must name declared fields.
 * Fail closed: unknown keys, refs the model cannot take, and missing
 * required inputs are 400s before any quote.
 */
import type { VendorInputSchema } from '@/lib/fal/catalogEligibility'

export const CANONICAL_KEYS = [
  'prompt',
  'negative_prompt',
  'aspect_ratio',
  'resolution',
  'duration',
  'num_outputs',
  'seed',
  'image_refs',
  'video_refs',
  'audio_refs',
  'generate_audio',
  'output_format',
] as const

const CONTROL_KEYS = new Set(['run_id', 'extra', 'approved_credits'])

/** Scalar settings: first declared synonym wins; dropped when the model has none. */
const SCALAR_SYNONYMS: Record<string, string[]> = {
  prompt: ['prompt'],
  negative_prompt: ['negative_prompt'],
  aspect_ratio: ['aspect_ratio'],
  resolution: ['resolution'],
  duration: ['duration'],
  num_outputs: ['num_images', 'batch_size', 'num_outputs'],
  seed: ['seed'],
  generate_audio: ['generate_audio', 'enable_audio', 'with_audio'],
  output_format: ['output_format'],
}

/** Media refs: single-value fields, then list fields. Never dropped silently. */
const REF_FIELDS: Record<'image_refs' | 'video_refs' | 'audio_refs', { single: string[]; list: string[] }> = {
  image_refs: {
    single: ['image_url', 'start_image_url', 'input_image_url'],
    list: ['image_urls', 'reference_image_urls', 'input_image_urls'],
  },
  video_refs: { single: ['video_url'], list: ['video_urls', 'reference_video_urls'] },
  audio_refs: { single: ['audio_url'], list: ['audio_urls'] },
}

/** Fal image models that size by preset instead of aspect_ratio. */
const IMAGE_SIZE_PRESETS: Record<string, string> = {
  '1:1': 'square_hd',
  '16:9': 'landscape_16_9',
  '9:16': 'portrait_16_9',
  '4:3': 'landscape_4_3',
  '3:4': 'portrait_4_3',
}

export type CanonicalMapResult = { body: Record<string, unknown> } | { error: string }

function refList(value: unknown, key: string): string[] | { error: string } {
  const list = typeof value === 'string' ? [value] : value
  if (!Array.isArray(list) || list.some((v) => typeof v !== 'string' || !v.trim())) {
    return { error: `${key} must be a list of URLs` }
  }
  return list.map((v: string) => v.trim())
}

/** Empty/unknown schema → common Fal field names, no declared-field checks. */
export function mapCanonicalArgs(
  args: Record<string, unknown>,
  schema: Partial<VendorInputSchema> | null | undefined
): CanonicalMapResult {
  const fields = schema?.fields && Object.keys(schema.fields).length ? schema.fields : null
  const has = (f: string) => (fields ? f in fields : false)
  // Vendor enums differ in case only (MiniMax on Higgsfield: '768P'); send the vendor's spelling.
  const props = (schema as { json_schema?: { properties?: Record<string, { enum?: unknown[] }> } } | null)?.json_schema
    ?.properties
  const vendorCase = (field: string, value: unknown) =>
    typeof value === 'string'
      ? (props?.[field]?.enum?.find((o) => typeof o === 'string' && o.toLowerCase() === value.toLowerCase()) ?? value)
      : value
  const body: Record<string, unknown> = {}

  for (const key of Object.keys(args)) {
    if (!CONTROL_KEYS.has(key) && !(CANONICAL_KEYS as readonly string[]).includes(key)) {
      return { error: `unknown parameter: ${key} (put model-specific options in extra)` }
    }
  }

  for (const [key, synonyms] of Object.entries(SCALAR_SYNONYMS)) {
    const value = args[key]
    if (value === undefined || value === null || value === '') continue
    const field = fields ? synonyms.find(has) : synonyms[0]
    if (field) body[field] = vendorCase(field, value)
    else if (key === 'aspect_ratio' && has('image_size') && IMAGE_SIZE_PRESETS[String(value)]) {
      body.image_size = IMAGE_SIZE_PRESETS[String(value)]
    }
  }

  for (const [key, { single, list }] of Object.entries(REF_FIELDS)) {
    if (args[key] === undefined || args[key] === null) continue
    const refs = refList(args[key], key)
    if ('error' in refs) return refs
    if (refs.length === 0) continue
    const singleField = fields ? single.find(has) : single[0]
    const listField = fields ? list.find(has) : list[0]
    if (refs.length === 1 && singleField) body[singleField] = refs[0]
    else if (listField) body[listField] = refs
    else if (singleField) return { error: `this model accepts only 1 item in ${key}` }
    else return { error: `this model does not accept ${key}` }
  }

  const extra = args.extra
  if (extra !== undefined && extra !== null) {
    if (typeof extra !== 'object' || Array.isArray(extra)) return { error: 'extra must be an object' }
    for (const [field, value] of Object.entries(extra as Record<string, unknown>)) {
      if (fields && !has(field)) return { error: `extra.${field} is not an input of this model` }
      if (field in body) return { error: `extra.${field} duplicates a canonical parameter` }
      body[field] = value
    }
  }

  for (const field of schema?.required ?? []) {
    if (body[field] === undefined) return { error: `missing required input: ${field}` }
  }
  if (typeof args.run_id === 'string') body.run_id = args.run_id
  return { body }
}
