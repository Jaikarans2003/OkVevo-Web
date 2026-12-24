/**
 * Live Fal `unit` quantity. Switch on the API unit string, not a guessed category.
 * `seconds` is output duration — never metrics.inference_time / timings.
 */

export class QuantityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuantityError';
  }
}

const IMAGE_SIZE_PRESETS: Record<string, { width: number; height: number }> = {
  square_hd: { width: 1024, height: 1024 },
  square: { width: 512, height: 512 },
  portrait_4_3: { width: 768, height: 1024 },
  portrait_16_9: { width: 576, height: 1024 },
  landscape_4_3: { width: 1024, height: 768 },
  landscape_16_9: { width: 1024, height: 576 },
};

const RESOLUTION_PX: Record<string, { width: number; height: number }> = {
  // Seedance 480p auto/16:9 measured output (job 5880d595); keep for token estimates.
  '480p': { width: 864, height: 496 },
  '720p': { width: 1280, height: 720 },
  '768p': { width: 1366, height: 768 },
  '1080p': { width: 1920, height: 1080 },
  '2k': { width: 2048, height: 1080 },
  '4k': { width: 3840, height: 2160 },
  '2160p': { width: 3840, height: 2160 },
};

export type QuantityInput = {
  unit: string;
  endpoint?: string;
  args?: Record<string, unknown>;
  payload?: unknown;
  /** Present so tests prove we ignore them for unit === "seconds". */
  metrics?: unknown;
  timings?: unknown;
  /** Priced before the run from the request alone: throw instead of assuming any length, size, count or frame number. */
  strict?: boolean;
};

const BINARY_MEGAPIXEL = 1024 * 1024;

/** Before the run: lengths, counts, sizes and frames only from the request. */
function strictQuantity(unit: string, endpoint: string, args: Record<string, unknown>): number {
  if (unit === 'request' || unit === 'requests' || unit === 'generation' || unit === 'generations') return 1;
  if (unit === 'seconds') {
    const seconds = parseDurationSeconds(args.duration);
    if (seconds == null) throw new QuantityError('seconds unit needs a requested length');
    return seconds;
  }
  const count = Number(args.num_images);
  if (unit === 'images') {
    if (!Number.isInteger(count) || count <= 0) throw new QuantityError('images unit needs a requested count');
    return count;
  }
  if (unit === 'megapixels' && isLtxVideo(endpoint)) {
    // Page: width × height × frames, decimal megapixels, rounded up. Presets have no stated pixel size.
    const size = asRecord(args.video_size);
    const width = Number(size?.width);
    const height = Number(size?.height);
    const frames = Number(args.num_frames);
    if (!(width > 0 && height > 0)) throw new QuantityError('video megapixels need an explicit width and height');
    if (!Number.isInteger(frames) || frames <= 0) throw new QuantityError('video megapixels need a frame count');
    return Math.ceil(megapixels(width, height, frames));
  }
  if (unit === 'megapixels') {
    // fal bills each image in whole 1024×1024-pixel megapixels, rounded up (estimate API, 24 Dec 2026).
    const dims = dimFromSize(args.image_size) || dimFromSize({ width: args.width, height: args.height });
    if (!dims) throw new QuantityError('image megapixels need a requested size');
    if (!Number.isInteger(count) || count <= 0) throw new QuantityError('image megapixels need a requested count');
    return Math.ceil((dims.width * dims.height) / BINARY_MEGAPIXEL) * count;
  }
  throw new QuantityError(`unit ${unit} is not priced before the run`);
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function positiveInt(n: number): number | null {
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

export function parseDurationSeconds(value: unknown): number | null {
  if (typeof value === 'number') return positiveInt(Math.round(value));
  if (typeof value !== 'string') return null;
  const t = value.trim().toLowerCase();
  if (!t || t === 'auto') return null;
  const m = /^(\d+(?:\.\d+)?)s?$/.exec(t);
  if (!m) return null;
  return positiveInt(Math.round(Number(m[1])));
}

function dimFromSize(value: unknown): { width: number; height: number } | null {
  if (typeof value === 'string') {
    const preset = IMAGE_SIZE_PRESETS[value.trim().toLowerCase()];
    if (preset) return preset;
    const m = /^(\d+)\s*x\s*(\d+)$/i.exec(value.trim());
    if (m) {
      const width = Number(m[1]);
      const height = Number(m[2]);
      if (width > 0 && height > 0) return { width, height };
    }
    const res = RESOLUTION_PX[value.trim().toLowerCase()];
    if (res) return res;
    return null;
  }
  const rec = asRecord(value);
  if (!rec) return null;
  const width = Number(rec.width);
  const height = Number(rec.height);
  if (width > 0 && height > 0) return { width, height };
  return null;
}

function imageCount(args: Record<string, unknown>, payload: unknown): number {
  const p = asRecord(payload);
  if (p && Array.isArray(p.images) && p.images.length > 0) return p.images.length;
  const n = Number(args.num_images);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return 1;
}

function imageDims(
  args: Record<string, unknown>,
  payload: unknown
): { width: number; height: number } {
  const p = asRecord(payload);
  if (p && Array.isArray(p.images)) {
    const first = asRecord(p.images[0]);
    const d = first ? dimFromSize(first) : null;
    if (d) return d;
  }
  const fromArgs =
    dimFromSize(args.image_size) ||
    dimFromSize(args.image_size_preset) ||
    dimFromSize({ width: args.width, height: args.height });
  if (fromArgs) return fromArgs;
  return { width: 1024, height: 1024 };
}

function videoDims(args: Record<string, unknown>, payload: unknown): { width: number; height: number } {
  const p = asRecord(payload);
  const video = p ? asRecord(p.video) : null;
  const fromPayload = video ? dimFromSize(video) : null;
  if (fromPayload) return fromPayload;
  const fromArgs =
    dimFromSize(args.resolution) ||
    dimFromSize({ width: args.width, height: args.height }) ||
    dimFromSize(args.image_size);
  if (fromArgs) return fromArgs;
  return RESOLUTION_PX['720p'];
}

function videoFrames(args: Record<string, unknown>, payload: unknown): number {
  const p = asRecord(payload);
  const video = p ? asRecord(p.video) : null;
  const fromPayload = Number(video?.num_frames ?? p?.num_frames);
  if (fromPayload > 0) return Math.floor(fromPayload);
  const fromArgs = Number(args.num_frames);
  if (fromArgs > 0) return Math.floor(fromArgs);
  const duration = outputDurationSeconds(args, payload) ?? 5;
  return Math.max(1, Math.round(duration * 24) + 1);
}

function outputDurationSeconds(args: Record<string, unknown>, payload: unknown): number | null {
  const requested = parseDurationSeconds(args.duration);
  if (requested != null) return requested;
  const p = asRecord(payload);
  const video = p ? asRecord(p.video) : null;
  return parseDurationSeconds(video?.duration ?? p?.duration);
}

function isLtxVideo(endpoint: string): boolean {
  return endpoint.includes('ltx-2.3') || endpoint.includes('ltx-video');
}

function megapixels(width: number, height: number, frames?: number): number {
  const px = frames && frames > 0 ? width * height * frames : width * height;
  return px / 1e6;
}

/**
 * Quantity for live `unit`. Throws QuantityError for units we refuse to guess.
 * Hard rule: unit === "seconds" never reads inference_time / timings.
 */
export function quantity(input: QuantityInput): number {
  const unit = input.unit.trim().toLowerCase();
  const args = input.args ?? {};
  const endpoint = input.endpoint ?? '';
  if (input.strict) return strictQuantity(unit, endpoint, args);

  if (unit === 'seconds') {
    // Do not read input.metrics / input.timings — wall-clock is not a billing unit.
    const seconds = outputDurationSeconds(args, input.payload);
    if (seconds == null) {
      throw new QuantityError('seconds unit needs output duration, not inference_time');
    }
    return seconds;
  }

  if (unit === 'images') {
    return imageCount(args, input.payload);
  }

  // Flat per-call units — quantity is always 1 request.
  if (unit === 'request' || unit === 'requests' || unit === 'generation' || unit === 'generations') {
    return 1;
  }

  if (unit === 'minutes') {
    const seconds = outputDurationSeconds(args, input.payload);
    if (seconds == null) {
      throw new QuantityError('minutes unit needs output duration');
    }
    return seconds / 60;
  }

  // One billed video. Fal's live unit string, not a guessed category.
  if (unit === 'videos') {
    const n = Number(args.num_videos ?? args.num_outputs);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
    return 1;
  }

  // Source-clip length. Same duration field as output seconds; missing → throw.
  if (unit === 'input seconds') {
    const seconds = outputDurationSeconds(args, input.payload);
    if (seconds == null) {
      throw new QuantityError('input seconds unit needs duration');
    }
    return seconds;
  }

  // "30 frames" / "16 frames": unit_price is per pack of N frames.
  const framePack = /^(\d+)\s*frames$/.exec(unit);
  if (framePack) {
    const pack = Number(framePack[1]);
    if (!Number.isFinite(pack) || pack <= 0) {
      throw new QuantityError(`bad frame pack: ${input.unit}`);
    }
    return videoFrames(args, input.payload) / pack;
  }

  if (unit === 'megapixels' || unit === 'processed megapixels') {
    if (isLtxVideo(endpoint) || endpoint.includes('seedvr/upscale/video')) {
      const { width, height } = videoDims(args, input.payload);
      const frames = videoFrames(args, input.payload);
      return Math.ceil(megapixels(width, height, frames));
    }
    const { width, height } = imageDims(args, input.payload);
    const n = imageCount(args, input.payload);
    return megapixels(width, height) * n;
  }

  if (unit === '1000 characters' || unit === 'characters') {
    const text = typeof args.text === 'string' ? args.text : '';
    if (!text) throw new QuantityError('characters unit needs text');
    return text.length / 1000;
  }

  if (unit === '1000 tokens') {
    const { width, height } = videoDims(args, input.payload);
    const duration = outputDurationSeconds(args, input.payload);
    if (duration == null) {
      throw new QuantityError('1000 tokens unit needs output duration');
    }
    // Match rateCard.seedanceKTokens: Seedance emits requested*24+1 frames;
    // Fal bills floor(h×w×frames/1024)/1000 (pinned job 5880d595).
    const frames = Math.round(duration * 24) + 1;
    return Math.floor((height * width * frames) / 1024) / 1000;
  }

  if (unit === 'compute seconds') {
    throw new QuantityError('compute seconds is not meterable in 6a');
  }

  // "units" and the literal unit "1" are not one image. Callers use historical price.
  if (unit === 'units' || unit === '1' || unit === 'credits') {
    throw new QuantityError(`refusing to guess quantity for unit=${input.unit}`);
  }

  throw new QuantityError(`unknown Fal unit: ${input.unit}`);
}

/**
 * A fal model page, checked by hand. `rates` (USD per unit) when a setting changes the
 * rate; `anchor` is the setting the live unit price is for. No `rates` = one rate for
 * every setting. Listed endpoints are the only ones priced from the live unit price.
 */
export type FalPage = {
  page: string;
  rates?: Record<string, number>;
  anchor?: string;
  key?: (args: Record<string, unknown>) => string | null;
  /** No count setting: one image per request. */
  oneImage?: true;
};

// Missing = no page rate; a default is never guessed.
const veoSound = (args: Record<string, unknown>) =>
  args.generate_audio == null ? null : args.generate_audio !== false && args.generate_audio !== 'false' ? 'sound' : 'quiet';
const veoRes = (args: Record<string, unknown>) => (args.resolution == null ? null : String(args.resolution).toLowerCase());
const veoKey = (args: Record<string, unknown>) => {
  const res = veoRes(args);
  const tier = res === '720p' || res === '1080p' ? 'hd' : res === '4k' ? '4k' : null;
  const sound = veoSound(args);
  return tier && sound && `${sound}|${tier}`;
};
const veoLiteKey = (args: Record<string, unknown>) => {
  const res = veoRes(args);
  const sound = veoSound(args);
  return res && sound && `${sound}|${res}`;
};
const resolutionKey = (args: Record<string, unknown>) =>
  typeof args.resolution === 'string' ? args.resolution.toLowerCase() : null;

const veoStandard = (path: string): [string, FalPage] => [
  `fal-ai/veo3.1${path}`,
  {
    page: `https://fal.ai/models/fal-ai/veo3.1${path}`,
    anchor: 'sound|hd',
    rates: { 'quiet|hd': 0.2, 'sound|hd': 0.4, 'quiet|4k': 0.4, 'sound|4k': 0.6 },
    key: veoKey,
  },
];
const veoFast = (path: string): [string, FalPage] => [
  `fal-ai/veo3.1/fast${path}`,
  {
    page: `https://fal.ai/models/fal-ai/veo3.1/fast${path}`,
    anchor: 'sound|hd',
    rates: { 'quiet|hd': 0.1, 'sound|hd': 0.15, 'quiet|4k': 0.3, 'sound|4k': 0.35 },
    key: veoKey,
  },
];
const veoLite = (path: string): [string, FalPage] => [
  `fal-ai/veo3.1/lite${path}`,
  {
    page: `https://fal.ai/models/fal-ai/veo3.1/lite${path}`,
    anchor: 'sound|720p',
    rates: { 'quiet|720p': 0.03, 'sound|720p': 0.05, 'quiet|1080p': 0.05, 'sound|1080p': 0.08 },
    key: veoLiteKey,
  },
];
const onePage = (id: string, extra: Partial<FalPage> = {}): [string, FalPage] => [
  id,
  { page: `https://fal.ai/models/${id}`, ...extra },
];

/** Pages read 24 Dec 2026. */
export const FAL_PAGES: Record<string, FalPage> = Object.fromEntries([
  veoStandard(''),
  veoStandard('/image-to-video'),
  veoStandard('/reference-to-video'),
  veoStandard('/first-last-frame-to-video'),
  [
    'fal-ai/veo3.1/extend-video',
    { page: 'https://fal.ai/models/fal-ai/veo3.1/extend-video', anchor: 'sound|hd', rates: { 'quiet|hd': 0.2, 'sound|hd': 0.4 }, key: veoKey },
  ],
  veoFast(''),
  veoFast('/image-to-video'),
  veoFast('/first-last-frame-to-video'),
  [
    'fal-ai/veo3.1/fast/extend-video',
    { page: 'https://fal.ai/models/fal-ai/veo3.1/fast/extend-video', anchor: 'sound|hd', rates: { 'quiet|hd': 0.1, 'sound|hd': 0.15 }, key: veoKey },
  ],
  veoLite(''),
  veoLite('/image-to-video'),
  onePage('fal-ai/ltx-2.3/text-to-video', { anchor: '1080p', rates: { '1080p': 0.08, '1440p': 0.16, '2160p': 0.32 }, key: resolutionKey }),
  onePage('alibaba/happy-horse/text-to-video', { anchor: '720p', rates: { '720p': 0.14, '1080p': 0.28 }, key: resolutionKey }),
  onePage('fal-ai/qwen-image'),
  onePage('fal-ai/flux-2/klein/9b'),
  onePage('fal-ai/recraft/v4.1/text-to-image', { oneImage: true }),
  onePage('fal-ai/ltx-2.3-22b/text-to-video'),
]);

/** Page rate for these settings ÷ the rate the live unit price is for; null = the page gives none. */
export function pageRatio(page: FalPage, args: Record<string, unknown>): number | null {
  if (!page.rates || !page.anchor || !page.key) return 1;
  const key = page.key(args);
  const rate = key == null ? undefined : page.rates[key];
  return rate ? rate / page.rates[page.anchor]! : null;
}

/** Page multipliers after unit_price × quantity. */
export function adjustedUsd(opts: {
  endpoint: string;
  args: Record<string, unknown>;
  unitPrice: number;
  qty: number;
}): number {
  const { endpoint, args, unitPrice, qty } = opts;
  let usd = unitPrice * qty;

  const page = FAL_PAGES[endpoint];
  const ran = endpoint.startsWith('fal-ai/veo3.1') ? { ...args, generate_audio: args.generate_audio ?? true, resolution: args.resolution ?? '720p' } : args;
  if (page) usd *= pageRatio(page, ran) ?? 1;

  if (endpoint.startsWith('fal-ai/nano-banana-pro')) {
    const res = String(args.resolution ?? args.image_size ?? '').toLowerCase();
    if (res.includes('4k')) usd *= 2;
    if (args.enable_web_search === true || args.web_search === true) {
      usd += 0.015 * (Number(args.num_images) > 0 ? Number(args.num_images) : 1);
    }
  }

  return usd;
}
