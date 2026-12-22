/** Strip vendor names from catalog descriptions (plan A5 / B1 description field). */
export function stripMediaVendorNames(text: string): string {
  return text
    .replace(/\bfal\.ai\b/gi, 'OkVevo')
    .replace(/\bHiggsfield\b/gi, 'OkVevo')
    .replace(/\bfal-ai\//gi, '')
    .replace(/(?<![.@/\w])\bfal\b(?![\w.-])/gi, 'OkVevo')
}

/** fal-ai/flux-2/klein/9b → flux-2-klein-9b (vendor-neutral slug). */
export function canonicalModelIdFromFalEndpoint(endpoint: string): string {
  return endpoint
    .trim()
    .replace(/^fal-ai\//i, '')
    .replace(/^fal\//i, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
}
