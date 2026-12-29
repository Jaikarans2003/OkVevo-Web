/** The colours of AI models in words and in order: the most serious first. The server decides the colour (vendorNow in lib/admin/models). */
import type { AdminLine, AdminProduct, AdminVendorModel, Flag } from '@/lib/admin/models'

export const FLAGS: Record<Flag, { label: string; className: string }> = {
  red: { label: 'Losing money', className: 'border-destructive/50 bg-destructive/10 text-destructive [.dark_&]:text-red-400' },
  yellow: { label: 'Vendor price went up', className: 'border-yellow-500/60 bg-yellow-500/15 text-yellow-800 [.dark_&]:text-yellow-300' },
  blue: { label: 'Saved cost too high', className: 'border-blue-500/50 bg-blue-500/10 text-blue-700 [.dark_&]:text-blue-300' },
  grey: { label: 'Unknown', className: 'bg-muted text-muted-foreground' },
  green: { label: 'OK', className: 'border-green-600/50 bg-green-600/10 text-green-700 [.dark_&]:text-green-400' },
}
export const ORDER = Object.keys(FLAGS) as Flag[]

export const flagsOf = (p: Pick<AdminProduct, 'models'>): Flag[] => p.models.flatMap((m) => m.lines.map((l) => l.flag))
/** Yellow because of our own campaign, not because the vendor got dearer. */
export const lowCampaign = (l: Pick<AdminLine, 'flag' | 'now'>) => l.flag === 'yellow' && !l.now?.upSince
/** Colour, words and how many prices, for a whole product. */
export const badges = (lines: Pick<AdminLine, 'flag' | 'now'>[]) =>
  ORDER.flatMap((f) => [true, false].map((low) => [f, low ? 'Campaign too low' : FLAGS[f].label, lines.filter((l) => l.flag === f && lowCampaign(l) === low).length] as const)).filter(([, , n]) => n)
/** Red first, then yellow; everything else keeps its order. */
const rank = (flags: Flag[]) => (flags.includes('red') ? 0 : flags.includes('yellow') ? 1 : 2)

/** The products with a price of this colour, red and yellow ones on top, on every level. */
export function arrange(products: AdminProduct[], colour: Flag | 'all'): AdminProduct[] {
  const byFlag = <T,>(list: T[], of: (x: T) => Flag[]) => [...list].sort((a, b) => rank(of(a)) - rank(of(b)))
  const model = (m: AdminVendorModel) => ({ ...m, lines: byFlag(m.lines, (l) => [l.flag]) })
  return byFlag(products.filter((p) => colour === 'all' || flagsOf(p).includes(colour)), flagsOf).map((p) => ({ ...p, models: byFlag(p.models.map(model), (m) => m.lines.map((l) => l.flag)) }))
}
