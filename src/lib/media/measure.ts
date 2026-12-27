/**
 * What a media file really is, read from its bytes: length, size and frames of a video or
 * audio file (mediabunny, pure JS: App Hosting has no ffprobe), width and height of a picture.
 */
import { imageSize } from 'image-size'
import { ALL_FORMATS, BufferSource, Input } from 'mediabunny'

export type FileFacts = {
  kind: 'image' | 'video' | 'audio'
  /** The request field the file was given in. */
  field?: string
  seconds?: number
  width?: number
  height?: number
  fps?: number
  frames?: number
}

/** Null when the file cannot be read. */
export async function measureFile(bytes: Uint8Array): Promise<FileFacts | null> {
  try {
    const { width, height } = imageSize(bytes)
    if (width && height) return { kind: 'image', width, height }
  } catch {
    // not a picture
  }
  const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS })
  try {
    const video = await input.getPrimaryVideoTrack()
    const track = video ?? (await input.getPrimaryAudioTrack())
    if (!track) return null
    // The end of the last frame of any track, like a player shows it.
    const seconds = await input.computeDuration()
    if (!(seconds > 0)) return null
    if (!video) return { kind: 'audio', seconds }
    const stats = await video.computePacketStats()
    return { kind: 'video', seconds, width: await video.getDisplayWidth(), height: await video.getDisplayHeight(), fps: stats.averagePacketRate, frames: stats.packetCount }
  } catch {
    return null
  } finally {
    input.dispose()
  }
}
