/**
 * The price of one job from our own price table (v1.0.2). No vendor is asked: the request picks
 * the vendor models that fit, their price lines and the measured files give the credits.
 * A setting without a price is refused with the values that have one; nothing is guessed.
 */
import { sql } from '@/lib/db/client'
import { sendOpsAlert } from '@/lib/ops/alert'
import { alertStore } from '@/lib/ops/alertStore'

import { mapCanonicalArgs } from './canonical'
import { fileFacts } from './fileFacts'
import { findProduct, pricingSettings, type Job, type VendorModel } from './products'
import { coded, type MediaQuoteError, type MediaQuoteResult, type QuoteCandidate } from './quote'
import { normalizeRequest } from './request'
import { orderRoutes } from './router'
import { misfit, priceOf, unpriced, vendorBody, withDefaults, type Misfit } from './rowPrice'
import { draftMade, UsageError, type DraftFacts, type FileFacts } from './usage'
import type { Vendor } from './vendors'

type Args = Record<string, unknown>
type Draft = DraftFacts & { id: string; vendor: Vendor }
type Fit = { model: VendorModel; body: Args; settings: Args; files: FileFacts[] }

/** What the files given can be used for, most likely first. */
function jobsFor(r: Args): Job[] {
  if (r.finish_draft) return ['finish']
  if (r.job) return [r.job as Job]
  if (r.video_refs) return ['edit', 'extend', 'reference', 'picture', 'text']
  if (r.start_image || r.end_image) return ['picture', 'reference', 'edit']
  if (r.image_refs || r.audio_refs || r.mask_image) return ['reference', 'edit', 'picture', 'text']
  return ['text', 'picture', 'reference', 'edit', 'extend']
}

const magnitude = (v: unknown) => {
  const m = String(v).toLowerCase().match(/^(\d+(?:\.\d+)?)(k|p)?$/)
  return m ? Number(m[1]) * (m[2] === 'k' ? 1000 : 1) : NaN
}

/** A finished draft of this user that its vendor can still complete. */
async function readDraft(uid: string, jobId: string): Promise<(Draft & { modelId: string }) | null> {
  const [r] = await sql<{ model_id: string; draft: Draft }[]>`
    select model_id, payload -> 'draft' as draft from public.media_jobs
     where id = ${jobId} and user_id = ${uid} and state = 'completed'
       and (payload -> 'draft' ->> 'until')::timestamptz > now()
  `
  return r ? { ...r.draft, modelId: r.model_id } : null
}

export async function quoteProduct(opts: {
  modelOrEndpoint: string
  args: Args
  runId: string
  uid: string
  /** The args are an OkVevo request; otherwise they are one vendor model's own body. */
  canonical?: boolean
}): Promise<MediaQuoteResult | MediaQuoteError> {
  let request = opts.args
  if (opts.canonical) {
    const normalized = normalizeRequest(opts.args)
    if ('fields' in normalized) return coded('invalid_setting', { fields: normalized.fields })
    request = normalized.request
  }
  const [product, pricing] = await Promise.all([findProduct(opts.modelOrEndpoint), pricingSettings()])
  if ('nearest' in product) return coded('model_not_found', { nearest: product.nearest })
  const refuse = (m: Misfit | undefined) => coded('invalid_setting', { fields: m?.fields ?? [] })

  let draft: Awaited<ReturnType<typeof readDraft>> | undefined
  if (opts.canonical && request.finish_draft) {
    draft = await readDraft(opts.uid, String(request.finish_draft))
    if (!draft || draft.modelId !== product.id) {
      return refuse(misfit({ field: 'finish_draft', reason: 'not_allowed', got: request.finish_draft, ask: 'That draft is not there any more. Make a new draft first.' }))
    }
  }

  const fits: Fit[] = []
  const misfits: Misfit[] = []
  const tryModels = async (models: VendorModel[]) => {
    const found: Fit[] = []
    for (const model of models) {
      const schema = { json_schema: model.schema }
      const { run_id: _run, approved_credits: _approved, client_ref: _ref, ...plain } = request
      const mapped = opts.canonical
        ? mapCanonicalArgs(draft ? { ...request, extra: { ...(request.extra as Args | undefined), draft_id: draft.id } } : request, schema, { type: product.type })
        : mapCanonicalArgs({ extra: plain }, schema, { type: product.type })
      if ('fields' in mapped) {
        misfits.push(mapped)
        continue
      }
      const files = await fileFacts(mapped.body, opts.uid)
      found.push({ model, body: withDefaults(mapped.body, model, files), settings: mapped.settings, files })
    }
    return found
  }

  const candidates: QuoteCandidate[] = []
  try {
    if (!opts.canonical) fits.push(...(await tryModels(product.models.filter((m) => m.vendorModelId === opts.modelOrEndpoint.trim()))))
    else {
      const jobs = new Map<Job, Fit[]>()
      for (const job of jobsFor(request)) {
        const found = await tryModels(product.models.filter((m) => m.job === job && (!draft || m.vendor === draft.vendor)))
        if (found.length) jobs.set(job, found)
      }
      // A clip can be edited, continued or only looked at, at different prices: the user decides.
      if (request.video_refs && jobs.size > 1) {
        return refuse(misfit({ field: 'job', reason: 'missing', allowed: [...jobs.keys()] }))
      }
      const best = [...jobs.values()][0] ?? []
      // Nothing said: 720p and 5 seconds, or the nearest a model takes.
      const far = (f: Fit) =>
        ([['resolution', 720], ['duration', 5]] as const).reduce((sum, [k, want]) => {
          const d = request[k] === undefined ? Math.abs(magnitude(f.settings[k]) - want) / want : 0
          return sum + (Number.isNaN(d) ? 0 : d)
        }, 0)
      const nearest = Math.min(...best.map(far))
      fits.push(...best.filter((f) => far(f) <= nearest + 1e-9))
    }
    for (const fit of fits) {
      const { model, body, files } = fit
      let p: ReturnType<typeof priceOf>
      try {
        p = priceOf(model, body, files, draft ?? undefined, pricing)
      } catch (err) {
        if (err instanceof UsageError) misfits.push(misfit({ field: err.field ?? 'model', reason: request[err.field ?? ''] === undefined ? 'missing' : 'not_allowed', ask: err.message }))
        else misfits.push(unpriced(model, body, files, draft ?? undefined, pricing))
        continue
      }
      if (!(p.credits > 0)) continue
      const made = draftMade(model.measure, body, files)
      candidates.push({
        vendor: model.vendor,
        vendorModelId: model.vendorModelId,
        tierKey: 'price_table',
        vendorCostUsd: p.costUsd,
        listUsd: p.costUsd,
        costSource: 'price_table',
        costRowId: null,
        settingsRowId: pricing.id,
        promotionId: null,
        percentOffApplied: 0,
        priceCredits: p.credits,
        floorApplied: false,
        args: vendorBody(body, model.send),
        settings: fit.settings,
        ...(p.upTo ? { upTo: true as const } : {}),
        price: {
          lines: model.lines.filter((l) => Object.entries(l.when).every(([k, v]) => p.usage.settings[k] === v)),
          usage: p.usage,
          fixed: p.fixed,
          measure: model.measure,
          settings: p.settings,
          ...(made ? { draft: made } : {}),
        },
      })
    }
  } catch (err) {
    if (err instanceof UsageError) return refuse(misfit({ field: err.field ?? 'files', reason: 'not_allowed', ask: err.message }))
    throw err
  }
  if (!candidates.length) return refuse(misfits.sort((a, b) => a.fields.length - b.fields.length)[0])

  const ordered = orderRoutes(
    candidates.map((c) => ({ vendor: c.vendor, vendorModelId: c.vendorModelId, priceCredits: c.priceCredits, certainty: 'live' })),
    { runId: opts.runId, modelId: product.id }
  ).map((o) => candidates.find((c) => c.vendor === o.vendor && c.vendorModelId === o.vendorModelId)!)
  const chosen = ordered[0]
  if (!chosen) {
    await sendOpsAlert(
      { severity: 'HIGH', condition: 'media-no-vendor', id: product.id, text: `media quote: every vendor of ${product.id} is failing right now` },
      { nowMs: Date.now(), store: alertStore(sql) }
    )
    return coded('model_unavailable', { message: 'This model is temporarily unavailable. Please try again later.' })
  }
  const all = ordered.map((c) => c.priceCredits)
  const [creditsMin, creditsMax] = [Math.min(...all), Math.max(...all)]
  return {
    modelId: product.id,
    holdCredits: creditsMax,
    creditsMin,
    creditsMax,
    settings: chosen.settings,
    message:
      creditsMin !== creditsMax
        ? 'Two makers can make this. You pay the price of the one that makes it; up to the higher price is held.'
        : chosen.upTo
          ? 'This is the most it can cost. You pay for what is really made; the rest comes back.'
          : 'This is the price for these settings.',
    chosen,
    candidates: ordered,
    vendorArgs: chosen.args,
    request,
    alwaysAsk: product.models.some((m) => m.alwaysAsk && ordered.some((c) => c.vendor === m.vendor && c.vendorModelId === m.vendorModelId)),
  }
}
