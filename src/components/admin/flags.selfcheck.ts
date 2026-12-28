/**
 * AI models: every colour has its own words, the filter finds it, red and yellow come first.
 * Run: npx tsx src/components/admin/flags.selfcheck.ts
 */
import assert from 'node:assert/strict'

import type { AdminProduct, Flag } from '@/lib/admin/models'

import { arrange, count, FLAGS, ORDER } from './flags'

const product = (id: string, ...models: Flag[][]) => ({ id, models: models.map((flags, i) => ({ id: `${id}${i}`, lines: flags.map((flag) => ({ flag })) })) }) as unknown as AdminProduct
const list = [product('fine', ['green']), product('dear', ['blue', 'green']), product('dark', ['grey']), product('rise', ['green'], ['green', 'yellow']), product('loss', ['yellow', 'red'])]
const ids = (colour: Flag | 'all') => arrange(list, colour).map((p) => p.id)

assert.deepEqual(ORDER, ['red', 'yellow', 'blue', 'grey', 'green'], 'the most serious first')
assert.equal(new Set(ORDER.map((f) => FLAGS[f].label)).size, 5, 'never colour alone')
assert.deepEqual(ids('all'), ['loss', 'rise', 'fine', 'dear', 'dark'])
for (const [colour, found] of [['red', ['loss']], ['yellow', ['loss', 'rise']], ['blue', ['dear']], ['grey', ['dark']], ['green', ['rise', 'fine', 'dear']]] as const) assert.deepEqual(ids(colour), found, colour)
const rise = arrange(list, 'yellow')[1]!
assert.deepEqual(rise.models.map((m) => m.lines.map((l) => l.flag)), [['yellow', 'green'], ['green']], 'also inside a product')
assert.deepEqual(count(['green', 'red', 'green']), [['red', 1], ['green', 2]])
console.log('flags.selfcheck: ok')
