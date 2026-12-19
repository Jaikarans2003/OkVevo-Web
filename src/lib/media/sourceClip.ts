/**
 * Billed seconds of the source clip for video models whose output length
 * follows an uploaded clip (no `duration` input). Price order: live vendor
 * estimate → this measured length × stored per-5 s cost → refuse.
 *
 * The URL is user-supplied: https only, every resolved address must be public
 * (checked at connect time, so DNS rebinding cannot swap in a private IP),
 * ≤ 3 redirects, ≤ 200 MiB, 30 s overall.
 */
import { createHash } from 'node:crypto'
import { lookup, type LookupAddress, type LookupOptions } from 'node:dns'
import type { IncomingMessage } from 'node:http'
import { get } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { pipeline, Transform } from 'node:stream'

import { parseBuffer, parseStream, type IAudioMetadata } from 'music-metadata'

const MAX_BYTES = 200 * 1024 * 1024
const TIMEOUT_MS = 30_000
const MAX_REDIRECTS = 3
const CACHE_TTL_MS = 10 * 60_000
const CACHE_MAX = 500

/**
 * Vendor paths billed by source-clip length, with the vendor-documented trim
 * (null = none documented, bill the full measured length). Explicit list so a
 * stray `video_url` on any other model cannot rescale its price.
 */
const CLIP_PRICED: [prefix: string, trimSeconds: number | null][] = [
  ['higgsfield/genjutsu/', 30],
  ['higgsfield/genjutsu-light/', null],
]

export const UNREADABLE_CLIP_ERROR =
  "OkVevo couldn't read the length of your video clip, so it can't price this job. Use a public MP4, MOV or WebM link (or a file under 20 MB) and try again."

const blocked = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const) {
  blocked.addSubnet(net, bits, 'ipv4')
}
for (const [net, bits] of [
  ['::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, bits, 'ipv6')
}

const nat64 = new BlockList()
nat64.addSubnet('64:ff9b::', 96, 'ipv6')

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address)
  if (!family) return true
  if (family === 4) return blocked.check(address, 'ipv4')
  if (nat64.check(address, 'ipv6')) {
    // NAT64 (DNS64 networks): judge the embedded IPv4 address.
    const hextets = new URL(`http://[${address}]`).hostname.slice(1, -1).split(':').slice(-2)
    const [hi, lo] = hextets.map((h) => Number.parseInt(h || '0', 16))
    return blocked.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4')
  }
  return blocked.check(address, 'ipv6')
}

function publicLookup(
  hostname: string,
  options: LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void
): void {
  lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err, '')
    const list = Array.isArray(address) ? address : [{ address, family }]
    if (list.length === 0 || list.some((a) => isBlockedAddress(a.address))) {
      return callback(new Error('source clip host is not public'), '')
    }
    callback(null, address, family)
  })
}

function open(url: URL, redirects: number, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (url.protocol !== 'https:') return reject(new Error('source clip must be https'))
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (isIP(host) && isBlockedAddress(host)) return reject(new Error('source clip host is not public'))
    const req = get(url, { lookup: publicLookup, signal }, (res) => {
      const status = res.statusCode ?? 0
      const location = res.headers.location
      if (status >= 300 && status < 400 && location && redirects > 0) {
        res.resume()
        const next = URL.canParse(location, url) ? new URL(location, url) : null
        if (!next) return reject(new Error('source clip redirect is not a URL'))
        resolve(open(next, redirects - 1, signal))
        return
      }
      if (status !== 200) {
        res.resume()
        reject(new Error(`source clip HTTP ${status}`))
        return
      }
      resolve(res)
    })
    req.on('error', reject)
  })
}

/** Longest of the audio-derived duration and every track header (silent video has only the latter). */
function durationOf(parsed: IAudioMetadata): number {
  return Math.max(parsed.format.duration ?? 0, ...parsed.format.trackInfo.map((t) => t.duration ?? 0))
}

async function urlSeconds(ref: string): Promise<number> {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  const res = await open(new URL(ref), MAX_REDIRECTS, signal)
  const size = Number(res.headers['content-length']) || undefined
  if (size && size > MAX_BYTES) {
    res.destroy()
    throw new Error('source clip too large')
  }
  let total = 0
  const capped = new Transform({
    transform(chunk: Buffer, _enc, done) {
      total += chunk.length
      done(total > MAX_BYTES ? new Error('source clip too large') : null, chunk)
    },
  })
  pipeline(res, capped, () => {})
  try {
    const parsed = await parseStream(capped, { mimeType: res.headers['content-type'], size }, { duration: true })
    return durationOf(parsed)
  } finally {
    res.destroy()
  }
}

async function dataUrlSeconds(ref: string): Promise<number> {
  const match = /^data:([^;,]+)?(;base64)?,/.exec(ref)
  if (!match?.[2]) return 0
  const bytes = Buffer.from(ref.slice(match[0].length), 'base64')
  if (bytes.length > MAX_BYTES) return 0
  const parsed = await parseBuffer(new Uint8Array(bytes), { mimeType: match[1] }, { duration: true })
  return durationOf(parsed)
}

// ponytail: per-instance cache (quote then submit usually hit the same instance); a miss re-downloads the clip.
const cache = new Map<string, { at: number; seconds: Promise<number | null> }>()

function clipSeconds(ref: string): Promise<number | null> {
  const key = createHash('sha256').update(ref).digest('hex')
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.seconds
  if (cache.size >= CACHE_MAX) cache.clear()
  const seconds = (ref.startsWith('data:') ? dataUrlSeconds(ref) : urlSeconds(ref))
    .catch(() => 0)
    .then((s) => (Number.isFinite(s) && s > 0 ? s : null))
  cache.set(key, { at: Date.now(), seconds })
  void seconds.then((s) => {
    if (s == null) cache.delete(key)
  })
  return seconds
}

export function isClipPriced(vendorModelId: string): boolean {
  return CLIP_PRICED.some(([prefix]) => vendorModelId.startsWith(prefix))
}

/** Whole seconds the vendor bills: measured length rounded up, cut at a documented trim. */
export function billedSeconds(measuredSeconds: number, vendorModelId: string): number {
  const trim = CLIP_PRICED.find(([prefix]) => vendorModelId.startsWith(prefix))?.[1]
  const seconds = Math.ceil(measuredSeconds)
  return trim ? Math.min(seconds, trim) : seconds
}

/** Null = the clip could not be read; the caller refuses the job. */
export async function sourceClipBilledSeconds(ref: string, vendorModelId: string): Promise<number | null> {
  const seconds = await clipSeconds(ref)
  return seconds == null ? null : billedSeconds(seconds, vendorModelId)
}
