/** Supplier names and hosts that must never reach a client reply. */
const SUPPLIER = /(?<![a-z])fal(?![a-z])|higgsfield|hf:|openrouter|tavily|cloudfront|amazonaws/gi

/** Every supplier name found in an API reply body (empty when clean). */
export function supplierNamesIn(body: unknown): string[] {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return [...(text ?? '').matchAll(SUPPLIER)].map((m) => m[0])
}
