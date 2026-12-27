/**
 * Media error codes (addendum 1 D, content row from addendum 2): each vendor reply maps
 * to one OkVevo code; the reply carries our sentence, 0 credits, and no vendor name.
 * Run: npx tsx src/lib/media/errors.selfcheck.ts
 */
import assert from 'node:assert/strict'

process.env.FAL_KEY ??= 'selfcheck-key'

const { failedJobError, MEDIA_ERROR_CODES, mediaErrorBody, mediaErrorStatus } = await import('./errors')
const { vendors } = await import('./vendors')

const fal = vendors.fal.readError
const hf = vendors.higgsfield.readError
const detail = (type: string, ctx?: Record<string, unknown>) => ({ detail: [{ type, loc: ['body', 'x'], msg: 'raw fal text', ctx }] })

const cases: Array<[string, ReturnType<typeof fal>, Partial<ReturnType<typeof fal>>]> = [
  ['fal 422 with limits', fal(422, detail('less_than_equal', { le: 10 })), { code: 'invalid_setting', retryable: false, nextVendor: false }],
  ['fal 422 enum', fal(422, detail('literal_error', { expected: "'5' or '10'" })), { code: 'invalid_setting' }],
  ['fal 422 image_load_error', fal(422, detail('image_load_error')), { code: 'unsupported_file', nextVendor: false }],
  ['fal 422 file_download_error', fal(422, detail('file_download_error')), { code: 'unsupported_file' }],
  ['fal 422 file_too_large', fal(422, detail('file_too_large')), { code: 'unsupported_file' }],
  ['fal 422 unsupported format', fal(422, detail('unsupported_video_format')), { code: 'unsupported_file' }],
  ['fal content policy', fal(422, detail('content_policy_violation')), { code: 'content_rejected', nextVendor: true, retryable: false }],
  ['fal no_media_generated', fal(422, detail('no_media_generated')), { code: 'generation_failed', nextVendor: false }],
  ['fal other 422', fal(422, detail('something_new')), { code: 'generation_failed' }],
  ['fal 5xx', fal(500, 'boom'), { code: 'generation_failed', retryable: true, nextVendor: true }],
  [
    'fal COMPLETED with error',
    fal(null, { status: 'COMPLETED', error: 'raw', error_type: 'internal' }),
    { code: 'generation_failed', retryable: true, nextVendor: true },
  ],
  [
    'fal COMPLETED with content error_type',
    fal(null, { status: 'COMPLETED', error: 'raw', error_type: 'content_policy_violation' }),
    { code: 'content_rejected', nextVendor: true },
  ],
  ['fal 403 locked', fal(403, '{"detail":"User is locked. Reason: Exhausted balance."}'), { code: 'model_unavailable', alertAdmin: true, nextVendor: true }],
  ['fal 401', fal(401, ''), { code: 'model_unavailable', alertAdmin: true, nextVendor: true }],
  ['fal 404', fal(404, ''), { code: 'model_unavailable', alertAdmin: false, nextVendor: true }],
  ['fal 429', fal(429, ''), { code: 'busy', retryable: true, nextVendor: true }],
  ['hf 400', hf(400, 'raw'), { code: 'invalid_setting', nextVendor: false }],
  ['hf 422', hf(422, 'raw'), { code: 'invalid_setting' }],
  ['hf nsfw', hf(null, 'nsfw'), { code: 'content_rejected', nextVendor: true }],
  ['hf 500', hf(500, 'raw'), { code: 'generation_failed', retryable: true, nextVendor: true }],
  ['hf failed', hf(null, 'failed'), { code: 'generation_failed', retryable: true, nextVendor: true }],
  ['hf 403', hf(403, 'raw'), { code: 'model_unavailable', alertAdmin: true, nextVendor: true }],
  ['hf 401', hf(401, 'raw'), { code: 'model_unavailable', alertAdmin: true }],
  ['hf 404', hf(404, 'raw'), { code: 'model_unavailable', alertAdmin: false, nextVendor: true }],
  ['hf 423', hf(423, 'raw'), { code: 'model_unavailable', nextVendor: true }],
  ['hf 503', hf(503, 'raw'), { code: 'model_unavailable', nextVendor: true }],
  ['hf 429', hf(429, 'raw'), { code: 'busy', retryable: true, nextVendor: true }],
]
for (const [name, got, want] of cases) {
  for (const [k, v] of Object.entries(want)) assert.equal(got[k as keyof typeof got], v, `${name}: ${k}`)
}

// Every failed job: the credits are back, and no vendor is named. Unknown reasons too.
for (const reason of [...MEDIA_ERROR_CODES, 'content_blocked', 'canceled', 'cancelled', 'timed_out', 'file_not_saved', 'unknown_output', 'no_output', 'vendor_failed', 'toString', undefined]) {
  const { message } = failedJobError(reason)
  assert.match(message, /Your credits were returned\./, String(reason))
  assert.doesNotMatch(message, /\bfal\b|higgsfield|vendor/i, String(reason))
}

for (const code of MEDIA_ERROR_CODES) {
  const body = mediaErrorBody(code, { job_id: 'j1' })
  assert.equal(body.error.code, code)
  assert.equal(body.error.credits_charged, 0, `${code}: never charged`)
  assert.equal(typeof body.error.retryable, 'boolean')
  assert.ok(body.error.message.length > 0, `${code}: has our sentence`)
  assert.doesNotMatch(JSON.stringify(body), /\bfal\b|higgsfield|raw fal text/i, `${code}: no vendor name`)
  assert.ok(mediaErrorStatus(code) >= 400 && mediaErrorStatus(code) < 600, `${code}: an HTTP error status`)
}

const withFields = mediaErrorBody('invalid_setting', {
  fields: [{ field: 'duration', reason: 'not_allowed', got: 5, allowed: [4, 6, 8], suggested: 4 }],
})
assert.equal(withFields.error.fields?.[0]?.field, 'duration')
assert.equal(mediaErrorStatus('invalid_setting'), 400, 'v1.0.1 keeps reading quote errors as 400')
assert.equal(mediaErrorStatus('model_not_found'), 400)

console.log('errors.selfcheck: ok')
