/**
 * Multi-route quote for canonical model ids (B5/B8, r6 Decisions 2–3).
 * Each route: live per-job estimate → manual cost (clip-priced video: × measured
 * seconds, unreadable clip → refuse) → hidden, priced by
 * resolve_media_price. Hold = highest candidate quote (Q3); one number.
 */
import { env } from '@/config/env'
import { sql } from '@/lib/db/client'
import { classifyMediaValue } from '@/lib/fal/mediaInputs'
import { isGatewayOutput, MediaResolveError, resolveUploadRefs } from '@/lib/fal/mediaResolve'
import type { PriceSnapshot } from '@/lib/fal/priceGate'

import {
  liveRouteCost,
  resolveMediaPrice,
  tierKeyFor,
  type LiveCost,
  type RoutePrice,
} from './mediaPrice'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'

import { mapCanonicalArgs } from './canonical'
import { mediaErrorBody, mediaErrorStatus, type MediaErrorCode } from './errors'
import { MEDIA_OUTPUT_PREFIX } from './outputStorage'
import { findModel, normalizeRequest } from './request'
import { orderRoutes, type PriceCertainty } from './router'
import { listAvailableRoutes, resolveActiveModelId } from './routes'
import { isClipPriced, sourceClipBilledSeconds, UNREADABLE_CLIP_ERROR } from './sourceClip'
import { capTokenArgs } from './tokenHold'

/** A priced route plus the body that route receives and the settings it uses, in OkVevo names. */
export type QuoteCandidate = RoutePrice & { args: Record<string, unknown>; settings: Record<string, unknown>; upTo?: true }

export type MediaQuoteResult = {
  modelId: string
  /** Approval number = hold = highest candidate-route quote. */
  holdCredits: number
  creditsMin: number
  creditsMax: number
  /** Settings the first vendor uses, defaults included (OkVevo names). */
  settings: Record<string, unknown>
  message: string
  chosen: QuoteCandidate
  /** Ordered by certainty, then cheapest (attempt order). */
  candidates: QuoteCandidate[]
  /** Body for the chosen route. */
  vendorArgs: Record<string, unknown>
  /** The client's request after normalization: one hash for every spelling. */
  request: Record<string, unknown>
  /** The user is asked in every mode (a trained character). */
  alwaysAsk?: boolean
}

export function mediaQuoteSnapshot(q: MediaQuoteResult, c: RoutePrice = q.chosen): PriceSnapshot {
  return {
    endpoint: c.vendorModelId,
    unit: 'request',
    unitPrice: c.vendorCostUsd,
    source: 'media_quote',
    fetchedAt: new Date().toISOString(),
    rawUsd: c.vendorCostUsd,
    media: {
      modelId: q.modelId,
      vendor: c.vendor,
      tierKey: c.tierKey,
      vendorCostUsd: c.vendorCostUsd,
      costSource: c.costSource,
      costRowId: c.costRowId,
      settingsRowId: c.settingsRowId,
      promotionId: c.promotionId,
      percentOffApplied: c.percentOffApplied,
      priceCredits: c.priceCredits,
      holdCredits: q.holdCredits,
      ...(c.price ? { price: c.price } : {}),
    },
  }
}

/** The routes that cost at most `credits`; the hold drops to the dearest of them. Null when none does. */
export function quoteWithin(q: MediaQuoteResult, credits: number): MediaQuoteResult | null {
  const candidates = q.candidates.filter((c) => c.priceCredits <= credits)
  const chosen = candidates[0]
  if (!chosen) return null
  const all = candidates.map((c) => c.priceCredits)
  return {
    ...q,
    holdCredits: Math.max(...all),
    creditsMin: Math.min(...all),
    creditsMax: Math.max(...all),
    settings: chosen.settings,
    chosen,
    candidates,
    vendorArgs: chosen.args,
  }
}

function certaintyOf(p: RoutePrice): PriceCertainty {
  if (p.costSource === 'live' || p.costSource === 'api' || p.costSource === 'price_table') return 'live'
  return p.costSource
}

export type MediaQuoteError = { error: string; status: number; body?: ReturnType<typeof mediaErrorBody> }

export const UNPINNED_LINK_ERROR =
  'Videos and audio must be files uploaded through OkVevo or earlier OkVevo results. Upload other files first.'

/**
 * Video/audio is priced by its length, so its bytes must not change between quote and submit:
 * uploads (generation-pinned), fal CDN files, our stored outputs and recorded earlier outputs.
 */
async function hasUnpinnedLink(value: unknown, key = ''): Promise<boolean> {
  if (Array.isArray(value)) return (await Promise.all(value.map((v) => hasUnpinnedLink(v, key)))).some(Boolean)
  if (value && typeof value === 'object') {
    return (await Promise.all(Object.entries(value).map(([k, v]) => hasUnpinnedLink(v, k)))).some(Boolean)
  }
  if (typeof value !== 'string' || !/video|audio/i.test(key)) return false
  const link = value.trim()
  if (!/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(link)) return false
  if (typeof classifyMediaValue(link) !== 'string') return false
  if (!URL.canParse(link)) return true
  const url = new URL(link)
  if (url.host === 'storage.googleapis.com' && url.pathname.startsWith(`/${env.firebase.storageBucket}/${MEDIA_OUTPUT_PREFIX}/`)) return false
  return !(await isGatewayOutput(link))
}

export function coded(code: MediaErrorCode, extra?: Parameters<typeof mediaErrorBody>[1]): MediaQuoteError {
  const body = mediaErrorBody(code, extra)
  return { error: body.error.message, status: mediaErrorStatus(code), body }
}

export async function quoteMediaModel(opts: {
  modelOrEndpoint: string
  args: Record<string, unknown>
  runId: string
  /** Caller: their uploads are signed for the vendor estimate (vendors can't read upload links). */
  uid: string
  /** B4: args are an OkVevo request; translate them onto each route's vendor schema. */
  canonical?: boolean
}): Promise<MediaQuoteResult | MediaQuoteError> {
  let request = opts.args
  let modelId: string | null
  if (opts.canonical) {
    const normalized = normalizeRequest(opts.args)
    if ('fields' in normalized) return coded('invalid_setting', { fields: normalized.fields })
    request = normalized.request
    const found = await findModel(opts.modelOrEndpoint)
    if ('nearest' in found) return coded('model_not_found', { nearest: found.nearest })
    modelId = found.id
  } else {
    modelId = await resolveActiveModelId(opts.modelOrEndpoint)
  }
  if (!modelId) {
    return { error: `unknown or inactive model: ${opts.modelOrEndpoint}`, status: 400 }
  }
  const [model] = await sql<{ type: 'image' | 'video' }[]>`
    select type from public.media_models where id = ${modelId}
  `
  const routes = await listAvailableRoutes(modelId)
  if (!model || routes.length === 0) {
    return { error: `no available routes for ${modelId}`, status: 400 }
  }

  const mapped = routes.map((route) =>
    opts.canonical
      ? mapCanonicalArgs(request, route.vendor_input_schema, { type: model.type })
      : { body: request, settings: {} }
  )
  const usable = routes.flatMap((route, i) => {
    const m = mapped[i]!
    return 'body' in m ? [{ route, args: capTokenArgs(route.vendor_model_id, m.body), settings: m.settings }] : []
  })
  if (usable.length === 0) {
    const fewest = mapped
      .flatMap((m) => ('fields' in m ? [m.fields] : []))
      .sort((a, b) => a.length - b.length)[0]
    return coded('invalid_setting', { fields: fewest ?? [] })
  }

  if ((await Promise.all(usable.map((u) => hasUnpinnedLink(u.args)))).some(Boolean)) {
    return { error: UNPINNED_LINK_ERROR, status: 400 }
  }
  let estimateArgs: Record<string, unknown>[]
  try {
    estimateArgs = await Promise.all(usable.map((u) => resolveUploadRefs(u.args, opts.uid)))
  } catch (err) {
    if (err instanceof MediaResolveError) return { error: err.message, status: 400 }
    throw err
  }

  const priced = await Promise.all(
    usable.map(async ({ route, args, settings }, i) => {
      let live: LiveCost | null = null
      let clipSeconds: number | undefined
      // Output length follows the source clip and the live estimate ignores it: price the
      // measured portal upload at the approved exact rate, never as the 5 s reference.
      if (model.type === 'video' && isClipPriced(route.vendor, route.vendor_input_schema)) {
        const seconds = await sourceClipBilledSeconds(args.video_url ?? args.video_urls, route.vendor_model_id)
        if (seconds == null) return 'unreadable_clip' as const
        clipSeconds = seconds
      } else {
        live = await liveRouteCost(route.vendor, route.vendor_model_id, estimateArgs[i]!)
      }
      const price = await resolveMediaPrice({
        vendor: route.vendor,
        vendorModelId: route.vendor_model_id,
        tierKey: tierKeyFor(args),
        live,
        body: args,
        clipSeconds,
      })
      return price ? { ...price, args, settings, ...(live?.upTo ? { upTo: true as const } : {}) } : null
    })
  )
  const prices = priced.filter((p): p is QuoteCandidate => p != null && p !== 'unreadable_clip')
  if (prices.length === 0 && priced.includes('unreadable_clip')) {
    return { error: UNREADABLE_CLIP_ERROR, status: 400 }
  }
  const ordered = orderRoutes(
    prices.map((p) => ({
      vendor: p.vendor,
      vendorModelId: p.vendorModelId,
      priceCredits: p.priceCredits,
      certainty: certaintyOf(p),
    })),
    { runId: opts.runId, modelId }
  )
  const candidates = ordered.map(
    (c) => prices.find((p) => p.vendor === c.vendor && p.vendorModelId === c.vendorModelId)!
  )
  const chosen = candidates[0]
  if (!chosen) {
    const nowMs = Date.now()
    await sendOpsAlert(
      { severity: 'HIGH', condition: 'media-no-vendor', id: modelId, text: `media quote: no vendor could price ${modelId}` },
      { nowMs, store: alertStore(sql) }
    )
    return coded('model_unavailable', { message: 'This model is temporarily unavailable. Please try again later.' })
  }

  const all = candidates.map((c) => c.priceCredits)
  const creditsMin = Math.min(...all)
  const creditsMax = Math.max(...all)
  return {
    modelId,
    holdCredits: creditsMax,
    creditsMin,
    creditsMax,
    settings: chosen.settings,
    message:
      creditsMin === creditsMax
        ? 'Price from the live estimate for these settings.'
        : 'Two makers can make this. You pay the price of the one that makes it; up to the higher price is held.',
    chosen,
    candidates,
    vendorArgs: chosen.args,
    request,
  }
}
