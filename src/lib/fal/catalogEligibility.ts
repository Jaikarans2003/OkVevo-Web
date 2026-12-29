/** A fal model's own input settings, read from its public API description. */

type Json = Record<string, unknown>

/** What a vendor model takes. */
export type VendorInputSchema = {
  fields: Record<string, 'array' | 'scalar'>
  required: string[]
  /** The vendor's own input schema; the translator and ajv read this. */
  json_schema?: Record<string, unknown>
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
