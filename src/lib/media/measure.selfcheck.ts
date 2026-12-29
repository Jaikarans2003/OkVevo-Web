/**
 * Real files are measured from their bytes: a video, a sound file and a picture.
 * Run: npx tsx src/lib/media/measure.selfcheck.ts
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { measureFile } from './measure'

async function main() {
  const mp4 = await measureFile(readFileSync(join(process.cwd(), 'public/videos/OkVevo_Loading_GIF.mp4')))
  assert.equal(mp4?.kind, 'video')
  assert.ok(mp4!.seconds! > 0 && mp4!.width! > 0 && mp4!.height! > 0 && mp4!.fps! > 0, JSON.stringify(mp4))
  assert.ok(Math.abs(mp4!.frames! - mp4!.seconds! * mp4!.fps!) <= 1.5, `frames fit length × rate: ${JSON.stringify(mp4)}`)

  // One second of silence, 8 kHz, 8 bit.
  const wav = Buffer.alloc(44 + 8000, 0x80)
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + 8000, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34)
  wav.write('data', 36); wav.writeUInt32LE(8000, 40)
  assert.deepEqual(await measureFile(wav), { kind: 'audio', seconds: 1 })

  const gif = Buffer.from('R0lGODlhAwACAIAAAAAAAP///yH5BAAAAAAALAAAAAADAAIAAAICjF8AOw==', 'base64')
  assert.deepEqual(await measureFile(gif), { kind: 'image', width: 3, height: 2 })

  assert.equal(await measureFile(Buffer.from('not a media file at all')), null)
  console.log('measure.selfcheck: ok')
}

void main()
