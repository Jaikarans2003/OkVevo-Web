/**
 * Vendor replies for the stuck-job tests, with ids, links, sizes and seeds replaced.
 * Recorded on staging, December 2026: both successes, the refusal's status, its HTTP 422 and
 * its signed message. The rest follow the vendors' public docs: the body of the 422, an
 * expired result, and Higgsfield's nsfw, failed, canceled and unknown-request replies.
 */
export const FAL_IMAGE = {
  seed: 1,
  images: [{ url: 'https://files.vendor.test/out.jpg', width: null, height: null, file_name: 'out.jpg', file_size: 2701922, content_type: 'image/jpeg' }],
}
export const FAL_VIDEO = {
  video: { url: 'https://files.vendor.test/out.mp4', file_name: 'out.mp4', file_size: 4185531, content_type: 'video/mp4' },
}
/** Recorded: a refused job's status looks exactly like a finished one. The refusal is only at its result address. */
export const falCompleted = (base: string) => ({ status: 'COMPLETED', response_url: base, metrics: { inference_time: 1.2 } })
/** The echoed `input` holds the user's own words: they must never decide why a job failed. */
const input = { prompt: 'a child plays with nsfw safety scissors', enable_safety_checker: false }
export const FAL_REFUSED = {
  detail: [{
    loc: ['body', 'prompt'],
    msg: 'The content could not be processed because it contained material flagged by a content checker.',
    type: 'content_policy_violation',
    url: 'https://docs.fal.ai/errors#content_policy_violation',
    input,
  }],
}
export const FAL_BAD_SETTING = {
  detail: [{ loc: ['body', 'duration'], msg: 'Input should be less than or equal to 15', type: 'less_than_equal', ctx: { le: 15 }, input }],
}
export const FAL_BAD_FILE = {
  detail: [{ loc: ['body', 'image_url'], msg: 'Failed to load the image', type: 'image_load_error', url: 'https://docs.fal.ai/errors#image_load_error', input }],
}
export const FAL_EXPIRED = { detail: 'Request not found' }
/** Recorded text of the signed message for the refused job. */
export const FAL_REFUSED_ERROR = 'Unexpected status code: 422'

export const HF_COMPLETED = { status: 'completed', request_id: 'r', images: [{ url: 'https://files.vendor.test/out.jpg', content_type: 'image/jpeg' }] }
export const HF_NSFW = { status: 'nsfw', request_id: 'r' }
export const HF_FAILED = { status: 'failed', request_id: 'r', error: 'Generation failed' }
export const HF_CANCELED = { status: 'canceled', request_id: 'r' }
export const HF_UNKNOWN_REQUEST = { detail: 'Request not found' }
