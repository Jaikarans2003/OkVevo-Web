/**
 * Higgsfield map: entries typed by real output, workflows flagged. Offline (no vendor calls).
 * Run: npx tsx src/lib/media/higgsfieldMap.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { listedRequest } from './canonical'
import { findHiggsfieldEntry, higgsfieldRouteSchema, loadHiggsfieldMap } from './higgsfieldMap'

const map = loadHiggsfieldMap()
const byId = new Map(map.map((e) => [e.mcp_id, e]))
assert.equal(byId.size, map.length, 'mcp_id is unique')
for (const e of map) {
  assert.ok(e.type === 'image' || e.type === 'video', `${e.mcp_id} type`)
  assert.ok(e.modes.length > 0, `${e.mcp_id} modes`)
}

for (const id of ['genjutsu-light-motion-transfer-v1-0', 'cinema-studio-4-0']) {
  const e = map.find((m) => m.mcp_id.startsWith(id.split('-v1')[0]!) && m.kind === 'workflow')
  assert.ok(e, `${id} present as workflow`)
  assert.equal(e.type, 'video', `${id} is video, not image`)
}
for (const family of ['kling-video', 'seedance']) {
  const entries = map.filter((e) => e.mcp_id.includes(family))
  assert.ok(entries.length > 0 && entries.every((e) => e.type === 'video'), `${family} under video`)
}
assert.equal(byId.get('soul-id')?.kind, 'workflow')
assert.ok(map.filter((e) => e.hidden_reason).every((e) => e.hidden_reason!.startsWith('vendor_rejects')))

const genjutsuLight = byId.get('genjutsu-light-motion-transfer-v1-0')!
assert.ok(genjutsuLight.input_schema?.properties?.resolution?.enum?.includes('480p'), 'genjutsu-light resolution is routed, not dropped')

for (const path of ['minimax/h3-lite/image-to-video', 'minimax/h3-highspeed/image-to-video']) {
  const route = higgsfieldRouteSchema(findHiggsfieldEntry(path)!)!
  const listed = listedRequest(route, 'video')
  assert.ok('body' in listed && typeof listed.body.image_url === 'string', `${path} list price asks with a photo`)
}

console.log('higgsfieldMap.selfcheck: ok')
