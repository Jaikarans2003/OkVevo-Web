/**
 * Standard Webhooks verification for Higgsfield deliveries
 * (docs.higgsfield.ai/how-to/webhooks).
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

const MAX_SKEW_SEC = 5 * 60

export type HiggsfieldWebhookAuth =
  | { ok: true }
  | { ok: false; status: number; error: string }

function hmacKeyFromWhsec(secret: string): Buffer {
  const raw = secret.trim()
  const b64 = raw.startsWith('whsec_') ? raw.slice('whsec_'.length) : raw
  return Buffer.from(b64, 'base64')
}

export function verifyHiggsfieldWebhook(
  headers: {
    id: string | null
    timestamp: string | null
    signature: string | null
  },
  rawBody: Buffer
): HiggsfieldWebhookAuth {
  const secret = (process.env.HF_WEBHOOK_SECRET ?? '').trim()
  if (!secret) {
    return { ok: false, status: 503, error: 'HF_WEBHOOK_SECRET missing' }
  }
  const id = headers.id?.trim() || ''
  const ts = headers.timestamp?.trim() || ''
  const sigHeader = headers.signature?.trim() || ''
  if (!id || !ts || !sigHeader) {
    return { ok: false, status: 400, error: 'missing webhook headers' }
  }
  const tsNum = Number(ts)
  if (!Number.isFinite(tsNum)) {
    return { ok: false, status: 400, error: 'bad webhook-timestamp' }
  }
  const nowSec = Math.floor(Date.now() / 1000)
  if (Math.abs(nowSec - tsNum) > MAX_SKEW_SEC) {
    return { ok: false, status: 400, error: 'webhook timestamp skew' }
  }

  const signedContent = `${id}.${ts}.${rawBody.toString('utf8')}`
  const expected = createHmac('sha256', hmacKeyFromWhsec(secret))
    .update(signedContent, 'utf8')
    .digest()

  const candidates = sigHeader
    .split(' ')
    .map((part) => part.trim())
    .filter(Boolean)
    .flatMap((part) => {
      const [, b64] = part.split(',', 2)
      if (!b64) return []
      const buf = Buffer.from(b64, 'base64')
      return buf.length === expected.length ? [buf] : []
    })

  for (const got of candidates) {
    if (timingSafeEqual(got, expected)) return { ok: true }
  }
  return { ok: false, status: 401, error: 'invalid webhook signature' }
}
