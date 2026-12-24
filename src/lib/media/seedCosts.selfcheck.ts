/**
 * Self-check: sheet seed parser (plan r6 Decision 20, Q4). Fixture prices are
 * made up — real vendor costs stay in the private sheet / JSON, never in git.
 * Run: npx tsx src/lib/media/seedCosts.selfcheck.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { hfRows, isPlainSheetNote, loadFalCosts, planSeed, planWrites } from '../../../scripts/seed-media-vendor-cost-overrides'

const range = hfRows(151, 'vendor/model-a', '$0.10 – $1.10 / sec · 480p – 4k · 4–30s')
assert.deepEqual(
  range.map((r) => [r.tier_key, r.cost_usd, r.source, r.unit]),
  [
    ['resolution=480p', 0.5, 'manual', 'second'],
    ['resolution=4k', 5.5, 'manual', 'second'],
  ],
  'range: only the two published end prices, reference 5 s; no midpoint average, no default'
)
assert.deepEqual(hfRows(152, 'vendor/model-e', '$0.10 – $1.10 / sec'), [], 'a range with no settings is not an exact price')

const single = hfRows(106, 'model-b', '$2.00 / request')
assert.deepEqual(single.map((r) => [r.tier_key, r.cost_usd, r.source, r.unit]), [['default', 2, 'manual', 'request']], 'flat price keeps its unit')

const plan = planSeed(
  new Map([
    [35, { B: 'Fal Is Not Hosting This, This Is Not Required.', D: 'fal-ai/model-c' }],
    [7, { B: 'Text tokens (per 1M): $1.00 input', D: 'vendor/token-model' }],
    [99, { B: 'No price shown on console · 480p – 1080p', D: 'hf:higgsfield/model-d' }],
    [66, { B: 'per-second pricing pasted from Fal', D: 'vendor/video-model' }],
  ]),
  { 'vendor/video-model': { unit: 'second', tiers: { '480p': 0.1, '720p': 0.2, '1080p': 0.4 } } }
)
assert.deepEqual(plan.hidden.map((h) => h.reason), ['fal_not_hosting', 'no_price_on_console'])
assert.deepEqual(plan.liveOnly.map((h) => h.path), ['vendor/token-model'], 'rows missing from the Fal cost file get no manual row')
assert.deepEqual(
  plan.seed.map((r) => [r.tier_key, r.cost_usd, r.unit]),
  [
    ['resolution=480p', 0.5, 'second'],
    ['resolution=720p', 1, 'second'],
    ['resolution=1080p', 2, 'second'],
  ],
  'Fal per-second rows store a 5 s reference job; no synthesized default'
)

const dir = mkdtempSync(path.join(os.tmpdir(), 'fal-costs-'))
const bad = path.join(dir, 'bad.json')
writeFileSync(bad, JSON.stringify({ 'vendor/x': { unit: 'second', tiers: { default: 0 } } }))
assert.throws(() => loadFalCosts(bad), /bad entry for vendor\/x/, 'zero or missing cost is rejected')
const good = path.join(dir, 'good.json')
writeFileSync(good, JSON.stringify({ 'vendor/x': { unit: 'image', tiers: { default: 0.1 } } }))
assert.equal(loadFalCosts(good)['vendor/x'].tiers.default, 0.1)

const sheetRow = (model_path: string, cost_usd: number) => ({ ...single[0]!, model_path, cost_usd })
const existingRow = (model_path: string, cost_usd: string, note: string | null) =>
  ({ vendor: single[0]!.vendor, model_path, tier_key: 'default', cost_usd, source: 'manual', note })
const sheet = [sheetRow('m-plain', 2), sheetRow('m-fixed', 2), sheetRow('m-hand', 2), sheetRow('m-new', 2)]
const live = [
  existingRow('m-plain', '1', 'sheet-x row 1: $1.00 / request'),
  existingRow('m-fixed', '3', 'sheet-x row 2: $2.00 / request | live estimate; Karan approved'),
  existingRow('m-hand', '4', 'vendor-confirmed rate'),
]
const kept = planWrites(sheet, live)
assert.deepEqual(kept.todo.map((r) => r.model_path), ['m-plain', 'm-new'], 'plain sheet rows update; corrections stay')
assert.deepEqual(kept.corrections.map((c) => c.row.model_path), ['m-fixed', 'm-hand'], 'corrections are reported')
assert.deepEqual(planWrites(sheet, live, true).todo.length, 4, '--replace-corrections overwrites them')
assert.ok(isPlainSheetNote('sheet-x row 1: a') && !isPlainSheetNote('sheet-x row 1: a | fix') && !isPlainSheetNote(null))

console.log('seedCosts.selfcheck ok')
