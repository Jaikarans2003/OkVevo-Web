/**
 * What we know about each file in a vendor request, from our own records only: a user's uploads,
 * our saved results and recorded vendor results. Prices are counted from these numbers, so
 * nothing the client says about a file is used.
 */
import { createHash } from 'node:crypto'

import { env } from '@/config/env'
import { sql } from '@/lib/db/client'
import { uploadExpired } from '@/lib/fal/uploads'

import type { MediaOutput } from './finish'
import type { FileFacts } from './measure'
import { MEDIA_OUTPUT_PREFIX } from './outputStorage'
import { UNPINNED_LINK_ERROR } from './quote'
import { linksIn, UsageError } from './usage'

/** "media-outputs/{job}/{file}" of one of our own saved results, else null. */
function savedPath(link: string): string | null {
  if (!URL.canParse(link)) return null
  const url = new URL(link)
  const root = `/${env.firebase.storageBucket}/`
  const path = decodeURIComponent(url.pathname)
  return url.host === 'storage.googleapis.com' && path.startsWith(`${root}${MEDIA_OUTPUT_PREFIX}/`) ? path.slice(root.length) : null
}

const known = (r: { kind: string | null; seconds: number | null; width: number | null; height: number | null } | undefined) =>
  r?.kind
    ? { kind: r.kind as FileFacts['kind'], ...(r.seconds ? { seconds: r.seconds } : {}), ...(r.width && r.height ? { width: r.width, height: r.height } : {}) }
    : null

async function factsOf(link: string, uid: string): Promise<FileFacts | null> {
  const upload = /^drama-upload:\/\/([0-9a-f-]{36})$/.exec(link)?.[1]
  if (upload) {
    const [r] = await sql<{ kind: string; seconds: number | null; width: number | null; height: number | null; created_at: Date }[]>`
      select kind, duration_seconds as seconds, width, height, created_at from public.drama_uploads where id = ${upload} and user_id = ${uid}
    `
    if (!r || uploadExpired(r.created_at.getTime(), Date.now())) throw new UsageError('That file is not in your uploads any more. Upload it again.')
    return known(r)
  }
  const path = savedPath(link)
  if (path) {
    const [r] = await sql<{ outputs: MediaOutput[] | null }[]>`select outputs from public.media_jobs where id = ${path.split('/')[1]!}`
    return r?.outputs?.find((o) => o.path === path)?.facts ?? null
  }
  const [r] = await sql<{ kind: string; seconds: number | null; width: number | null; height: number | null }[]>`
    select kind, seconds, width, height from public.fal_media_index where id = ${createHash('sha256').update(link).digest('hex')}
  `
  return known(r)
}

/**
 * Every file of a request with its measured facts. A video or audio link we never measured is
 * refused (its bytes could change between price and run); an unknown picture link has no size.
 */
export async function fileFacts(body: Record<string, unknown>, uid: string): Promise<FileFacts[]> {
  return Promise.all(
    linksIn(body, '', '').map(async ({ kind, field, link }) => {
      const f = await factsOf(link, uid)
      if (!f && kind !== 'image' && !savedPath(link)) throw new UsageError(UNPINNED_LINK_ERROR, `${kind}_refs`)
      if (f && f.kind !== kind) throw new UsageError(`One of the files is not ${kind === 'audio' ? 'a sound file' : kind === 'video' ? 'a video' : 'a picture'}.`, `${kind}_refs`)
      return { ...f, kind, field }
    })
  )
}
