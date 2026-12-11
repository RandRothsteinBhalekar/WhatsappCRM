/**
 * Catalogue image download with a small tile cache.
 *
 * Only https images on the store's own host are fetched: the URLs come
 * from the store's product API, and nothing else should be reachable
 * from here.
 */
import { renderTile } from './contact-sheet'
import type { CropBox } from './crops'

const DEFAULT_TIMEOUT_MS = 15_000
const TILE_CACHE_MAX = 600

const tileCache = new Map<string, Buffer>()

export async function fetchCatalogueImage(
  url: string,
  storeUrl: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Buffer | null> {
  let target: URL
  let store: URL
  try {
    target = new URL(url)
    store = new URL(storeUrl)
  } catch {
    return null
  }
  if (target.protocol !== 'https:' || target.host !== store.host) return null

  const res = await fetch(target, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) return null
  const type = res.headers.get('content-type') ?? ''
  if (!type.startsWith('image/')) return null
  const buffer = Buffer.from(await res.arrayBuffer())
  return buffer.length > 0 ? buffer : null
}

/** A 256px JPEG tile of one crop of a catalogue image (cached). */
export async function catalogueTile(
  url: string,
  storeUrl: string,
  crop: CropBox | null,
): Promise<Buffer | null> {
  const key = `${url}|${crop?.name ?? 'full'}`
  const hit = tileCache.get(key)
  if (hit) return hit
  const bytes = await fetchCatalogueImage(url, storeUrl)
  if (!bytes) return null
  const tile = await renderTile(bytes, crop)
  tileCache.set(key, tile)
  if (tileCache.size > TILE_CACHE_MAX) {
    const oldest = tileCache.keys().next().value
    if (oldest !== undefined) tileCache.delete(oldest)
  }
  return tile
}

/** Test hook. */
export function clearTileCache(): void {
  tileCache.clear()
}
