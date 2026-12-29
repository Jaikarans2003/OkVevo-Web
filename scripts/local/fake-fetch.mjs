/**
 * Loaded into the website by `npm run local`: vendor addresses get pretend answers, and no other outside
 * address is called (only Google's fonts, for the build). Media jobs are refused by the pretend vendors, so they fail and are refunded.
 */
import http from 'node:http'
import https from 'node:https'

const allowed = (host) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host) || /^fonts\.(googleapis|gstatic)\.com$/.test(host)
// Packages that do not use fetch (Razorpay, S3).
for (const mod of [http, https]) {
  for (const name of ['request', 'get']) {
    const real = mod[name]
    mod[name] = (...args) => {
      const to = typeof args[0] === 'string' ? new URL(args[0]) : args[0]
      const host = to.hostname ?? to.host?.split(':')[0] ?? 'localhost'
      if (!to.socketPath && !allowed(host)) throw new Error(`Local test: ${host} is not called.`)
      return real.apply(mod, args)
    }
  }
}

const real = globalThis.fetch
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
const cost = async (path, args) => (await real('http://127.0.0.1:55399/cost', { method: 'POST', body: JSON.stringify({ path, args }) })).json()
/** A pretend chat reply, word by word. */
function chat({ model, stream }) {
  const id = `gen-local-${Date.now()}`, usage = { prompt_tokens: 200, completion_tokens: 12, cost: 0.01 }
  const words = 'This is a pretend reply. No real model was asked.'.split(/(?<= )/)
  if (!stream) return json({ id, model, choices: [{ index: 0, message: { role: 'assistant', content: words.join('') }, finish_reason: 'stop' }], usage })
  const parts = [...words.map((content) => ({ id, model, choices: [{ index: 0, delta: { content } }] })), { id, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }]
  return new Response(new ReadableStream({
    async start(c) {
      const say = (s) => c.enqueue(new TextEncoder().encode(`data: ${s}\n\n`))
      for (const p of parts) { say(JSON.stringify(p)); await new Promise((r) => setTimeout(r, 60)) }
      say('[DONE]'); c.close()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
}
globalThis.fetch = async (input, init) => {
  const u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
  if (allowed(u.hostname) || !/^https?:$/.test(u.protocol)) return real(input, init)
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
  if (u.href.startsWith('https://api.fal.ai/v1/models/pricing/estimate')) {
    if (!body.items) return json({}, 404)
    return json({ items: await Promise.all(body.items.map(async (i, index) => {
      const c = await cost(i.endpoint_id, i.input)
      return c ? { index, status: 'complete', confidence: 'exact', cost_subtotal: c.list, cost_total: c.list * (1 - c.off / 100), percent_discount: c.off } : { index, error: { type: 'not_supported' } }
    })) })
  }
  if (u.href.startsWith('https://api.fal.ai/v1/models/pricing')) return json({ prices: [{ endpoint_id: u.searchParams.get('endpoint_id'), unit_price: 0.04, unit: 'images', currency: 'USD' }] })
  if (u.href.startsWith('https://api.higgsfield.ai/estimate/')) {
    const c = await cost(u.pathname.slice('/estimate/'.length), body)
    if (!c) return json({}, 404)
    const round = (n) => Math.round(n * 1000) / 1000
    return json({ usd: round(c.list * (1 - c.off / 100)) || 0.001, discount: { usd: round((c.list * c.off) / 100), percentage: c.off } })
  }
  if (u.href.startsWith('https://openrouter.ai/api/v1/models')) {
    const model = { id: 'local/pretend', name: 'Pretend model', context_length: 128_000, pricing: { prompt: '0.000001', completion: '0.000005' } }
    return json({ data: u.pathname.endsWith('/models') ? [model] : model })
  }
  if (u.href === 'https://openrouter.ai/api/v1/chat/completions') return chat(body)
  console.log(`Local test: call to ${u.hostname} not made`)
  throw new Error('The local test calls no outside address.')
}
