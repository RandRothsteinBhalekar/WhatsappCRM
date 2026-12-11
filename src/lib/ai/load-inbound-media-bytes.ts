import fs from 'node:fs/promises'
import path from 'node:path'
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import { aiRequestTimeoutMs } from './defaults'

const BUCKETS = new Set(['avatars', 'chat-media', 'flow-media'])

function mediaRoot() {
  return process.env.MEDIA_ROOT || path.join(process.cwd(), 'data', 'media')
}

export interface LoadInboundMediaBytesArgs {
  mediaUrl: string | null
  mimeType?: string | null
  metaMediaId?: string | null
  accessToken?: string | null
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface InboundMediaBytes {
  buffer: Buffer
  mimeType: string
}

/**
 * Resolve `/api/media/{bucket}/...` (relative or absolute) to a path under
 * MEDIA_ROOT. Returns null when the URL is not our media serve path.
 */
export function localMediaPathFromUrl(mediaUrl: string): string | null {
  let pathname = mediaUrl.trim()
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname
    } catch {
      return null
    }
  }
  if (!pathname.startsWith('/api/media/')) return null
  const rest = pathname.slice('/api/media/'.length)
  const segments = rest.split('/').filter(Boolean).map(decodeURIComponent)
  if (segments.length < 2) return null
  const [bucket, ...parts] = segments
  if (!BUCKETS.has(bucket)) return null
  const objectPath = parts.join('/')
  if (!objectPath || objectPath.includes('..')) return null
  return path.join(mediaRoot(), bucket, objectPath)
}

/**
 * Load inbound media bytes for Whisper / vision:
 * 1) local disk when mediaUrl points at /api/media/...
 * 2) https fetch (non-HTML)
 * 3) Meta download via media id
 */
export async function loadInboundMediaBytes(
  args: LoadInboundMediaBytesArgs,
): Promise<InboundMediaBytes | null> {
  const mimeFallback =
    (args.mimeType ?? 'application/octet-stream').split(';')[0].trim() ||
    'application/octet-stream'
  const timeoutMs = args.timeoutMs ?? aiRequestTimeoutMs()
  const fetchImpl = args.fetchImpl ?? fetch

  if (args.mediaUrl?.startsWith('data:')) {
    const match = /^data:([^;,]+);base64,([a-z0-9+/=\s]+)$/i.exec(args.mediaUrl.trim())
    if (match) {
      const buffer = Buffer.from(match[2].replace(/\s/g, ''), 'base64')
      if (buffer.length > 0) {
        return { buffer, mimeType: match[1] || mimeFallback }
      }
    }
  }

  if (args.mediaUrl) {
    const localPath = localMediaPathFromUrl(args.mediaUrl)
    if (localPath) {
      try {
        const buffer = await fs.readFile(localPath)
        if (buffer.length > 0) {
          return { buffer, mimeType: mimeFallback }
        }
      } catch {
        // Fall through to HTTP / Meta.
      }
    }

    if (/^https?:\/\//i.test(args.mediaUrl)) {
      try {
        const res = await fetchImpl(args.mediaUrl, {
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (res.ok) {
          const contentType =
            res.headers.get('content-type')?.split(';')[0].trim() || mimeFallback
          // HTML 404 shells from a broken media route must not be treated as media.
          if (!contentType.includes('text/html')) {
            const buffer = Buffer.from(await res.arrayBuffer())
            if (buffer.length > 0) {
              return { buffer, mimeType: contentType }
            }
          }
        }
      } catch {
        // Fall through to Meta.
      }
    }
  }

  if (args.metaMediaId && args.accessToken) {
    try {
      // Split the remaining budget across Meta lookup + CDN download so a
      // hung Graph call cannot burn the whole webhook `after()` window.
      const perHop = Math.max(3_000, Math.floor(timeoutMs / 2))
      const info = await getMediaUrl({
        mediaId: args.metaMediaId,
        accessToken: args.accessToken,
        timeoutMs: perHop,
      })
      const downloaded = await downloadMedia({
        downloadUrl: info.url,
        accessToken: args.accessToken,
        timeoutMs: perHop,
      })
      return {
        buffer: downloaded.buffer,
        mimeType:
          downloaded.contentType.split(';')[0].trim() || mimeFallback,
      }
    } catch (err) {
      console.warn('[ai media] Meta download failed:', err)
      return null
    }
  }

  return null
}
