/**
 * Source-clip billed seconds: rounding, documented trim, SSRF guard, MP4 read.
 * Run: npx tsx src/lib/media/sourceClip.selfcheck.ts
 */
import assert from 'node:assert/strict'

import { billedSeconds, isBlockedAddress, isClipPriced, sourceClipBilledSeconds } from './sourceClip'

assert.equal(billedSeconds(14.2, 'higgsfield/genjutsu/motion-transfer/v1.0'), 15)
assert.equal(billedSeconds(45, 'higgsfield/genjutsu/restyle/v1.0'), 30)
assert.equal(billedSeconds(45, 'higgsfield/genjutsu-light/motion-transfer/v1.0'), 45)

assert.equal(isClipPriced('higgsfield/genjutsu/restyle/v1.0'), true)
assert.equal(isClipPriced('higgsfield/genjutsu-light/object-swap/v1.0'), true)
assert.equal(isClipPriced('fal-ai/kling-video/v2/master/text-to-video'), false)
assert.equal(isClipPriced('higgsfield-ai/soul/standard'), false)

for (const ip of ['198.18.0.1', '192.0.0.8', '64:ff9b::a9fe:a9fe', '64:ff9b::7f00:1', '64:ff9b::10.0.0.1', '::7f00:1', 'fec0::1', 'ff02::1', '::ffff:a9fe:a9fe', '127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'not-an-ip']) {
  assert.equal(isBlockedAddress(ip), true, ip)
}
for (const ip of ['8.8.8.8', '142.250.72.14', '2606:4700::1111', '64:ff9b::238:5b23']) assert.equal(isBlockedAddress(ip), false, ip)

const model = 'higgsfield/genjutsu/motion-transfer/v1.0'
assert.equal(await sourceClipBilledSeconds('http://example.com/a.mp4', model), null)
assert.equal(await sourceClipBilledSeconds('https://127.0.0.1/a.mp4', model), null)
assert.equal(await sourceClipBilledSeconds('https://[::1]/a.mp4', model), null)
assert.equal(await sourceClipBilledSeconds('https://localhost/a.mp4', model), null)
assert.equal(await sourceClipBilledSeconds('file:///etc/passwd', model), null)
assert.equal(await sourceClipBilledSeconds('data:video/mp4;base64,AAAA', model), null)
assert.equal(await sourceClipBilledSeconds('foo.mp4', model), null)
assert.equal(await sourceClipBilledSeconds('/a.mp4', model), null)

// Minimal silent MP4 (video track only): ftyp + moov/mvhd + trak/mdia(mdhd 12.3 s, hdlr vide).
function box(type: string, ...body: Buffer[]): Buffer {
  const inner = Buffer.concat(body)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(8 + inner.length, 0)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, inner])
}
const mvhd = Buffer.alloc(100)
mvhd.writeUInt32BE(1000, 12)
mvhd.writeUInt32BE(12_300, 16)
mvhd.writeUInt32BE(0x00010000, 20)
mvhd.writeUInt16BE(0x0100, 24)
mvhd.writeUInt32BE(2, 96)
const tkhd = Buffer.alloc(84)
tkhd.writeUInt32BE(0x00000003, 0)
tkhd.writeUInt32BE(1, 12)
tkhd.writeUInt32BE(12_300, 20)
const mdhd = Buffer.alloc(24)
mdhd.writeUInt32BE(1000, 12)
mdhd.writeUInt32BE(12_300, 16)
mdhd.writeUInt16BE(0x55c4, 20)
const hdlr = Buffer.concat([Buffer.alloc(8), Buffer.from('vide', 'latin1'), Buffer.alloc(12), Buffer.from('Video\0', 'latin1')])
const ftyp = box('ftyp', Buffer.from('isom', 'latin1'), Buffer.alloc(4), Buffer.from('isommp41', 'latin1'))
const mp4 = Buffer.concat([
  ftyp,
  box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd), box('mdia', box('mdhd', mdhd), box('hdlr', hdlr)))),
])
assert.equal(await sourceClipBilledSeconds(`data:video/mp4;base64,${mp4.toString('base64')}`, model), 13)

console.log('sourceClip.selfcheck: ok')
