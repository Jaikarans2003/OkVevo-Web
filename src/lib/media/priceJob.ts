export type PriceLine = {
  meter: string                    // what the vendor bills: output_second, input_video_second, output_pixel, video_token…
  when: Record<string, string>     // settings this line is for: { resolution: '720p', audio: 'yes' }
  usd: number                      // vendor cost before discount
  per: number                      // 1 second, 1,000 tokens, 1,048,576 pixels…
  roundUp?: boolean                // bill whole units only
  included?: number                // first units already paid by another line
  min?: number                     // smallest number of units billed
  campaignCredits?: number | null  // Karan's price per unit; null = normal price
}
export type Usage = {
  settings: Record<string, string>
  amounts: Record<string, number>
  /** After the run: amounts that are still the most it could be, because only the vendor's bill counts them. */
  open?: string[]
}
export type Settings = { creditsPerUsd: number; markup: number; roundUsdUpTo?: number }

/** One job: Σ units × price. Throws when anything has no price. Never guess. */
export function priceJob(lines: PriceLine[], use: Usage, s: Settings) {
  const hit = lines.filter((l) => Object.entries(l.when).every(([k, v]) => use.settings[k] === v))
  let costUsd = 0
  let campaign = 0 // credits from lines that have a campaign price
  let normalUsd = 0 // cost of the other lines
  for (const meter of new Set(lines.map((l) => l.meter))) {
    const amount = meter === 'request' ? 1 : use.amounts[meter]
    if (amount === undefined) throw new Error(`not measured: ${meter}`)
    if (amount === 0) continue
    const [line, second] = hit.filter((l) => l.meter === meter)
    if (!line || second) throw new Error(`no single price for ${meter} with these settings`)
    const raw = amount / line.per
    const units = Math.max(0, Math.max(line.min ?? 0, line.roundUp ? Math.ceil(raw - 1e-9) : raw) - (line.included ?? 0))
    costUsd += units * line.usd
    if (line.campaignCredits != null) campaign += units * line.campaignCredits
    else normalUsd += units * line.usd
  }
  const up = (n: number, step: number) => Math.ceil(n / step - 1e-6) * step
  if (s.roundUsdUpTo) [costUsd, normalUsd] = [up(costUsd, s.roundUsdUpTo), up(normalUsd, s.roundUsdUpTo)]
  return { costUsd, credits: Math.ceil(campaign + normalUsd * s.creditsPerUsd * s.markup - 1e-6) }
}
