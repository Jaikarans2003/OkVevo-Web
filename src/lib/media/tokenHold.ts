/**
 * Hold for Fal routes billed per token: vendor rates × the request's worst-case
 * token counts, rounded up to $0.0001 like Fal. Settle stays the normal capture
 * (billed cost × markup, never above the hold). Rates are Fal's public pricing
 * text (sheet column B); caps come from each endpoint's OpenAPI limits and Fal's
 * pricing/estimate quantities (2026-12-21). Unknown vendor maxima are assumptions
 * marked below — a bill above the hold is absorbed and alerted by capture.
 */
type Args = Record<string, unknown>

type TokenSpec = {
  /** USD per 1M tokens. */
  rates: { textIn: number; imageIn: number; textOut: number; imageOut: number }
  /** Worst-case tokens per input image. */
  imageIn: number
  /** Extra input tokens (template, prompt enhancement, video/pdf, web search), billed at textIn. */
  extraIn: (a: Args) => number
  /** Outputs per request; default num_images. */
  outputs?: (a: Args) => number
  /** Worst-case image (or video) tokens per output. */
  imageOut: (a: Args) => number
  /** Worst-case text/thinking tokens per output. */
  textOut: (a: Args) => number
  /** Vendor limit params pinned on the body so the caps above hold. */
  pin?: Args
}

const MP = 1024 * 1024
const TEMPLATE_TOKENS = 1_000
// ponytail: assumed caps for inputs Fal does not bound (15 MB video/pdf, search results); revisit with real bills.
const MEDIA_DOC_TOKENS = 300_000
const WEB_SEARCH_TOKENS = 32_000

function str(v: unknown): string {
  return typeof v === 'string' ? v.toLowerCase() : ''
}

function customPixels(a: Args): number | null {
  const s = a.image_size as { width?: unknown; height?: unknown } | undefined
  const w = Number(s?.width)
  const h = Number(s?.height)
  return s && typeof s === 'object' && w > 0 && h > 0 ? w * h : null
}

function inputImages(a: Args): number {
  const list = Array.isArray(a.image_urls) ? a.image_urls.length : 0
  return list + ['image_url', 'mask_url', 'markup_image_url'].filter((k) => typeof a[k] === 'string' && a[k]).length
}

/** Fal's output_image_tokens at 1 MP (square_hd), max of gpt-image-2.5 / 2.6; `auto` quality may pick max. */
const GPT_QUALITY_TOKENS: Record<string, number> = { low: 824, medium: 1449, high: 1756, xhigh: 3122, max: 7024, auto: 7024 }

const gptImage: TokenSpec = {
  rates: { textIn: 5, imageIn: 8, textOut: 10, imageOut: 30 },
  // ponytail: Fal's estimate cannot size input images; 8k ≥ OpenAI high-fidelity input (~6.2k + tiles).
  imageIn: 8_000,
  extraIn: () => TEMPLATE_TOKENS,
  // Presets and `auto` are ≤ 1 MP (Fal prices `auto` as square_hd). Bigger custom sizes: Fal counts at most
  // 2.05× the 1 MP tokens, at 2048² and at 3840×2160 (2026-12-27).
  imageOut: (a) =>
    Math.ceil(
      (GPT_QUALITY_TOKENS[str(a.quality) || 'high'] ?? GPT_QUALITY_TOKENS.max) *
        Math.min(2.1, Math.max(1, (customPixels(a) ?? MP) / MP)) *
        (str(a.output_format) === 'gif' ? Number(a.frame_count) || 9 : 1)
    ),
  // ponytail: reasoning/revised-prompt output has no documented max; 4k per output.
  textOut: () => 4_096,
}

const NANO_RATES = { textIn: 1.764, imageIn: 1.764, textOut: 8.823, imageOut: 35.294 }
/** Fal's exact output_image_tokens per resolution; 8K assumed 4× the 4K pixels. */
const NANO_RES_TOKENS: Record<string, number> = { '1k': 1120, '2k': 1680, '4k': 3780, '8k': 15_120 }
/** Thinking per output: ~6× Fal's approximate quantity (high ≈ 1280). */
const NANO_THINKING_TOKENS: Record<string, number> = { none: 1_024, minimal: 1_024, medium: 4_096, high: 8_192 }

const nanoBananaEdit = (rates: TokenSpec['rates'], fixedRes: string | null, defaultThinking: string): TokenSpec => ({
  rates,
  imageIn: 1120,
  extraIn: (a) =>
    TEMPLATE_TOKENS +
    (a.video_url ? MEDIA_DOC_TOKENS : 0) +
    (a.pdf_url ? MEDIA_DOC_TOKENS : 0) +
    (a.enable_web_search === true ? WEB_SEARCH_TOKENS : 0),
  imageOut: (a) => NANO_RES_TOKENS[fixedRes ?? (str(a.resolution) || '1k')] ?? NANO_RES_TOKENS['4k'],
  textOut: (a) => NANO_THINKING_TOKENS[str(a.thinking_level) || defaultThinking] ?? NANO_THINKING_TOKENS.high,
  pin: { limit_generations: true },
})

/** h3: 16-px patches (256 px/token, assumed); presets ≤ 1 MP, `auto` ≤ 2048², custom ≤ 20 MP. */
function h3Pixels(a: Args): number {
  const custom = customPixels(a)
  if (custom) return Math.min(custom, 20_000_000)
  return !a.image_size || str(a.image_size) === 'auto' ? 4 * MP : MP
}

/** MAI: 1,024 tokens per ~1 MP (Fal's example); 1K presets ≈ 1 MP (+12.5% headroom), else the 2048² cap. */
function maiPixels(a: Args): number {
  const custom = customPixels(a)
  if (custom) return Math.min(custom, 4 * MP)
  return a.image_size && str(a.resolution || '1k') === '1k' ? 1.125 * MP : 4 * MP
}

export const TOKEN_SPECS: Record<string, TokenSpec> = {
  'google/gemini-omni-flash/reference-to-video': {
    rates: { textIn: 1.875, imageIn: 1.875, textOut: 21.875, imageOut: 21.875 },
    imageIn: 1120,
    extraIn: () => TEMPLATE_TOKENS,
    outputs: () => 1,
    // "≈ $0.13/s at 720p" = 5,943 output tokens/s; 6,400/s leaves ~8% headroom.
    imageOut: (a) => Math.ceil(Number.parseFloat(String(a.duration ?? 8)) || 8) * 6_400,
    textOut: () => 2_048,
  },
  'openai/gpt-image-2': {
    ...gptImage,
    // Fal's tokens at square_hd: low 196, medium 1,756 (the shared table's `high`), high 7,024 (its `max`).
    imageOut: (a) => gptImage.imageOut({ ...a, quality: { low: 'low', medium: 'high' }[str(a.quality)] ?? 'max' }),
  },
  'openai/gpt-image-2.5/sunburst/edit': gptImage,
  'openai/gpt-image-2.6/sunburst/edit': gptImage,
  'minimax/h3-image/highspeed/edit': {
    rates: { textIn: 2.3, imageIn: 3, textOut: 0, imageOut: 7.6 },
    // ponytail: inputs up to 8192² are assumed downscaled to ≤ 4 MP before tokenizing.
    imageIn: Math.ceil((4 * MP) / 256),
    // Prompt enhancement is billed as input text.
    extraIn: () => TEMPLATE_TOKENS + 4_000,
    imageOut: (a) => Math.ceil(h3Pixels(a) / 256),
    textOut: () => 0,
  },
  'google/nano-banana-2.1/edit': nanoBananaEdit(NANO_RATES, null, 'medium'),
  'google/nano-banana-3/upsample': {
    rates: NANO_RATES,
    imageIn: 1120,
    extraIn: () => TEMPLATE_TOKENS,
    outputs: (a) => Math.max(1, inputImages(a)),
    imageOut: (a) => NANO_RES_TOKENS[str(a.resolution) || '2k'] ?? NANO_RES_TOKENS['8k'],
    textOut: () => 1_024,
  },
  'google/nano-banana-lite/edit': nanoBananaEdit(
    { textIn: 0.3125, imageIn: 0.3125, textOut: 1.875, imageOut: 37.5 },
    '1k',
    'none'
  ),
  'microsoft/mai-image-2.7/flash/edit': {
    rates: { textIn: 1.75, imageIn: 2.5, textOut: 0, imageOut: 10 },
    imageIn: (4 * MP) / 1024,
    extraIn: () => TEMPLATE_TOKENS,
    outputs: () => 1,
    imageOut: (a) => Math.ceil(maiPixels(a) / 1024),
    textOut: () => 0,
  },
}

/** Body with the vendor limit params pinned (token routes only). */
export function capTokenArgs(endpoint: string, args: Args): Args {
  const pin = TOKEN_SPECS[endpoint]?.pin
  return pin ? { ...args, ...pin } : args
}

/** Worst-case tokens for one request, per meter of the price table; null when the route is not token-billed. */
export function tokenAmounts(endpoint: string, args: Args, images = inputImages(args)): Record<string, number> | null {
  const spec = TOKEN_SPECS[endpoint]
  if (!spec) return null
  const n = Number(args.num_images)
  const outputs = spec.outputs ? spec.outputs(args) : Number.isInteger(n) && n > 0 ? n : 1
  // Every BPE / byte-fallback token covers ≥ 1 UTF-8 byte, so bytes bound prompt tokens.
  const promptTokens = ['prompt', 'system_prompt', 'negative_prompt'].reduce(
    (sum, k) => sum + (typeof args[k] === 'string' ? Buffer.byteLength(args[k] as string) : 0),
    0
  )
  const input_text_token = promptTokens + spec.extraIn(args)
  const input_image_token = images * spec.imageIn
  const output_text_token = outputs * spec.textOut(args)
  const output_image_token = outputs * spec.imageOut(args)
  return {
    input_text_token,
    input_text_token_cached: 0,
    input_image_token,
    input_image_token_cached: 0,
    output_text_token,
    output_image_token,
    input_token: input_text_token + input_image_token,
    output_token: output_text_token + output_image_token,
  }
}

/** Worst-case USD for one request on a per-token Fal route; null when the route is not token-billed. */
export function tokenHoldUsd(endpoint: string, args: Args): number | null {
  const t = tokenAmounts(endpoint, args)
  if (!t) return null
  const r = TOKEN_SPECS[endpoint]!.rates
  const micros =
    t.input_text_token! * r.textIn + t.input_image_token! * r.imageIn + t.output_image_token! * r.imageOut + t.output_text_token! * r.textOut
  return Math.ceil(micros / 100) / 10_000
}
