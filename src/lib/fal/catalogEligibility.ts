/**
 * Which Fal endpoints may become active catalog models.
 * Image and video outputs only. File upload and lyrics/text stay out.
 * Bria edit / background-removal / expand / erase / upscale activate only
 * when every required input maps to a canonical param.
 */

const IMAGE_CATEGORIES = new Set(['text-to-image', 'image-to-image'])
const VIDEO_CATEGORIES = new Set([
  'text-to-video',
  'image-to-video',
  'video-to-video',
  'audio-to-video',
])

/** Vendor required fields we can fill from the canonical request. */
const CANONICAL_FIELDS = new Set([
  'prompt',
  'instruction',
  'object_name',
  'negative_prompt',
  'image_url',
  'image_urls',
  'start_image_url',
  'end_image_url',
  'reference_image_urls',
  'ref_image_url',
  'video_url',
  'video_urls',
  'reference_video_urls',
  'audio_url',
  'audio_urls',
  'reference_audio_urls',
  'aspect_ratio',
  'resolution',
  'image_size',
  'duration',
  'num_outputs',
  'num_images',
  'batch_size',
  'seed',
  'generate_audio',
  'output_format',
])

export type OutputGate =
  | { action: 'price'; type: 'image' | 'video' }
  | {
      action: 'hide'
      reason: 'utility_endpoint' | 'unsupported_output_type'
      /** Null when the row must not be inserted (audio, text, upload). */
      type: 'image' | 'video' | null
    }

export function isUtilityEndpoint(endpointId: string, category: string): boolean {
  const id = endpointId.toLowerCase()
  const cat = category.toLowerCase()
  if (/\/files\/upload|(^|\/)upload(\/|$)|file-upload/.test(id) || cat.includes('upload')) {
    return true
  }
  if (/\/lyrics(\/|$|-)/.test(id) || /generate\/lyrics/.test(id)) return true
  if (cat === 'text-to-text' || cat === 'llm') return true
  return false
}

export function classifyOutput(endpointId: string, category: string): OutputGate {
  const cat = category.trim().toLowerCase()
  const visual = IMAGE_CATEGORIES.has(cat) ? 'image' : VIDEO_CATEGORIES.has(cat) ? 'video' : null
  if (isUtilityEndpoint(endpointId, cat)) {
    return { action: 'hide', reason: 'utility_endpoint', type: visual }
  }
  if (!visual) return { action: 'hide', reason: 'unsupported_output_type', type: null }
  return { action: 'price', type: visual }
}

export type BriaTool = 'edit' | 'background_removal' | 'expand' | 'erase' | 'upscale'

export function briaTool(endpointId: string): BriaTool | null {
  const id = endpointId.toLowerCase()
  if (/erase|eraser/.test(id)) return 'erase'
  if (/expand/.test(id)) return 'expand'
  if (/upscale|increase-resolution/.test(id)) return 'upscale'
  if (
    /background\/remove|background-removal|remove-background|rmbg|guided-remove-background/.test(id)
  ) {
    return 'background_removal'
  }
  if (/\/edit(\/|$)/.test(id)) return 'edit'
  return null
}

export type BriaDecision =
  | { activate: true; type: 'image' | 'video'; modes: ['image_edit'] | ['video_to_video'] }
  | { activate: false; reason: 'inputs_not_canonical' }

/**
 * `required` is the OpenAPI required list. Null means the schema was missing
 * or had no properties, so we cannot tell what the call needs.
 */
export function briaRoute(
  endpointId: string,
  category: string,
  required: string[] | null
): BriaDecision | null {
  if (!briaTool(endpointId)) return null
  if (!required) return { activate: false, reason: 'inputs_not_canonical' }
  if (required.some((field) => !CANONICAL_FIELDS.has(field))) {
    return { activate: false, reason: 'inputs_not_canonical' }
  }
  const video =
    VIDEO_CATEGORIES.has(category.trim().toLowerCase()) || /\/video\//.test(endpointId.toLowerCase())
  return video
    ? { activate: true, type: 'video', modes: ['video_to_video'] }
    : { activate: true, type: 'image', modes: ['image_edit'] }
}

type Json = Record<string, unknown>

/** Route input contract stored on media_model_routes.vendor_input_schema (B4). */
export type VendorInputSchema = {
  fields: Record<string, 'array' | 'scalar'>
  required: string[]
  /** The vendor's own input schema; the translator and ajv read this. */
  json_schema?: Record<string, unknown>
}

/** Root required fields for a Fal queue OpenAPI doc. Null when the schema is empty. */
export function requiredFieldsFromOpenApi(doc: unknown, endpoint: string): string[] | null {
  return inputSchemaFromOpenApi(doc, endpoint)?.required ?? null
}

/** Root input fields (array vs scalar) + required list. Null when the schema is empty. */
export function inputSchemaFromOpenApi(doc: unknown, endpoint: string): VendorInputSchema | null {
  if (!doc || typeof doc !== 'object') return null
  const root = doc as Json
  const paths = root.paths as Record<string, Json> | undefined
  const post = paths?.[`/${endpoint}`]?.post as Json | undefined
  const schema = (
    (post?.requestBody as Json | undefined)?.content as Json | undefined
  )?.['application/json'] as Json | undefined
  const ref = (schema?.schema as Json | undefined)?.$ref
  if (typeof ref !== 'string') return null
  const name = ref.split('/').pop()
  if (!name) return null
  const schemas = ((root.components as Json | undefined)?.schemas ?? {}) as Record<string, Json>
  const required = new Set<string>()
  const fields: Record<string, 'array' | 'scalar'> = {}
  const seen = new Set<string>()
  const isArray = (prop: Json): boolean => {
    if (prop.type === 'array') return true
    if (typeof prop.$ref === 'string') {
      const target = schemas[prop.$ref.split('/').pop() ?? '']
      return Boolean(target && target.type === 'array')
    }
    return (['anyOf', 'oneOf', 'allOf'] as const).some(
      (k) => Array.isArray(prop[k]) && (prop[k] as Json[]).some((c) => c && typeof c === 'object' && isArray(c))
    )
  }
  // anyOf / oneOf branches are alternatives (e.g. image_urls | video_url | pdf_url): their
  // fields count, their required lists do not.
  const visit = (node: Json, alternative = false) => {
    if (typeof node.$ref === 'string') {
      const next = node.$ref.split('/').pop()
      if (!next || seen.has(next)) return
      seen.add(next)
      const child = schemas[next]
      if (child) visit(child, alternative)
      return
    }
    if (!alternative && Array.isArray(node.required)) {
      for (const field of node.required) {
        if (typeof field === 'string') required.add(field)
      }
    }
    if (node.properties && typeof node.properties === 'object') {
      for (const [field, prop] of Object.entries(node.properties as Record<string, Json>)) {
        fields[field] = prop && typeof prop === 'object' && isArray(prop) ? 'array' : 'scalar'
      }
    }
    for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
      if (Array.isArray(node[key])) {
        for (const child of node[key] as unknown[]) {
          if (child && typeof child === 'object') visit(child as Json, alternative || key !== 'allOf')
        }
      }
    }
  }
  visit({ $ref: `#/components/schemas/${name}` })
  if (Object.keys(fields).length === 0) return null
  return { fields, required: [...required], json_schema: inlineRefs(schemas[name], schemas, [name]) as Json }
}

/** The input schema with every `$ref` inlined, so it validates on its own. A cycle becomes `{}`. */
function inlineRefs(node: unknown, schemas: Record<string, Json>, stack: string[]): unknown {
  if (Array.isArray(node)) return node.map((n) => inlineRefs(n, schemas, stack))
  if (!node || typeof node !== 'object') return node
  const ref = (node as Json).$ref
  if (typeof ref === 'string') {
    const name = ref.split('/').pop() ?? ''
    return schemas[name] && !stack.includes(name) ? inlineRefs(schemas[name], schemas, [...stack, name]) : {}
  }
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, inlineRefs(v, schemas, stack)]))
}

export async function readFalInputSchema(endpoint: string): Promise<VendorInputSchema | null> {
  const url = `https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=${encodeURIComponent(endpoint)}`
  try {
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) return null
    return inputSchemaFromOpenApi(await res.json(), endpoint)
  } catch {
    return null
  }
}

export async function readFalRequired(endpoint: string): Promise<string[] | null> {
  return (await readFalInputSchema(endpoint))?.required ?? null
}
