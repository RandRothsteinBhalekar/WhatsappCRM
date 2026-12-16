/**
 * Match an inbound customer photo to catalogue products by comparing the
 * images themselves.
 *
 *   1. Download the photo once.
 *   2. In parallel: describe it in words (existing vision call), and rank
 *      catalogue design + colour groups by local image similarity.
 *   3. Build a shortlist: the top visual groups plus the top text-tier
 *      products for the description.
 *   4. Show the vision model the photo and a numbered contact sheet of the
 *      shortlist, and take its pick.
 *
 * Only the vision pick names products. Similarity alone is not reliable
 * enough for that: in the live sweep the top candidate was the right design
 * about 70-75% of the time at every confidence level tested, so without a
 * pick the visual ranking still orders the shortlist but names nothing, and
 * the existing text tiers decide. Every stage degrades; the result never
 * throws.
 */
import { planConversation } from '../woocommerce/query-planner'
import { selectFromCatalogue } from '../woocommerce/retrieve-products'
import type { CatalogueItem, CatalogueSnapshot } from '../woocommerce/catalogue'
import { catalogueTile, fetchCatalogueImage } from '../visual/image-fetch'
import { buildContactSheet, MAX_TILES } from '../visual/contact-sheet'
import { cropImage, cropBoxByName, QUERY_CROPS, type CropBox } from '../visual/crops'
import { getDefaultEmbedder, type Embedder } from '../visual/embedder'
import {
  ensureVisualIndex,
  groupKeyOf,
  imageUrlsOf,
  passesColorGate,
  photoQueryFrom,
  rankByImage,
  visualIndexRows,
  type VisualMatch,
} from '../visual/visual-index'
import { postgresVectorStore, type VectorStore } from '../visual/vector-store'
import type { AiConfig } from './types'
import { describeProductImage, formatPhotoAttributes, parsePhotoAttributes } from './vision-describe'
import { loadInboundMediaBytes } from './load-inbound-media-bytes'
import { pickFromContactSheet, photoForPick } from './visual-rerank'

/** Visual candidates kept for the contact sheet. */
export const VISUAL_TOP = 9
/** Text-tier products kept for the contact sheet. */
export const TEXT_TOP = MAX_TILES - VISUAL_TOP
/** Whole visual branch: embedding the photo, waiting for the index, ranking. */
export const VISUAL_BUDGET_MS = 15_000
/** How long a request waits for the index before ranking with what is ready. */
export const VISUAL_INDEX_WAIT_MS = 8_000
export const PICK_TIMEOUT_MS = 15_000

export interface MatchDeps {
  embedder?: Embedder
  store?: VectorStore
  describe?: typeof describeProductImage
  pick?: typeof pickFromContactSheet
  loadMedia?: typeof loadInboundMediaBytes
  fetchImage?: (url: string) => Promise<Buffer | null>
  /** 256px tile for the contact sheet; defaults to the cached store-image loader. */
  tile?: (url: string, crop: CropBox | null) => Promise<Buffer | null>
  colorWeight?: number
  indexWaitMs?: number
  /** Image URLs to leave out of the visual ranking (eval: hide the photo's own source image). */
  excludeImageUrls?: Set<string>
}

export interface MatchPhotoArgs {
  config: AiConfig
  snapshot: CatalogueSnapshot
  mediaUrl: string | null
  mimeType: string | null
  metaMediaId: string | null
  accessToken: string | null
  /** Budget for downloading the photo and describing it. */
  describeTimeoutMs: number
  visualBudgetMs?: number
  pickTimeoutMs?: number
  deps?: MatchDeps
}

export type MatchSource = 'vision_pick' | 'none'

export interface ShortlistEntry {
  item: CatalogueItem
  key: string
  from: 'visual' | 'text'
  imageUrl: string | null
  crop: string | null
}

export interface PhotoMatch {
  /** Vision description, the same text enrichment has always used. */
  description: string | null
  /** Best first, at most 3. */
  matches: CatalogueItem[]
  source: MatchSource
  shortlist: ShortlistEntry[]
  /** Tile numbers the model picked (1-based into the sheet), or null if no pick was made. */
  picks: number[] | null
  /** The contact sheet sent to the pick, when one was built (for review). */
  sheetJpeg: Buffer | null
  visual: VisualMatch[]
  timingsMs: Record<string, number>
}

/** The planner-facing turn text for a description, same shape enrichment writes. */
export function photoTurnText(description: string): string {
  const formatted = formatPhotoAttributes(parsePhotoAttributes(description)) ?? description
  return `Customer sent a product photo. [Photo looks like: ${formatted}]`
}

function withTimeout<T>(work: Promise<T>, ms: number, fallback: T, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const guarded = work.catch((err) => {
    console.warn(`[photo match] ${label} failed:`, err instanceof Error ? err.message : err)
    return fallback
  })
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`[photo match] ${label} exceeded ${ms}ms`)
      resolve(fallback)
    }, ms)
  })
  return Promise.race([guarded, timeout]).finally(() => clearTimeout(timer))
}

async function mapInOrder<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  return Promise.all(items.map(fn))
}

async function visualRanking(args: {
  media: { buffer: Buffer }
  snapshot: CatalogueSnapshot
  deps: MatchDeps
}): Promise<VisualMatch[]> {
  const { media, snapshot, deps } = args
  const storeUrl = snapshot.storeUrl
  const embedder = await (deps.embedder ?? getDefaultEmbedder())
  const store = deps.store ?? postgresVectorStore()
  const fetchImage = deps.fetchImage ?? ((url: string) => fetchCatalogueImage(url, storeUrl))

  // Start (or join) the index run. It keeps going after this request returns;
  // this request waits a bounded time, then ranks with whatever is indexed.
  const indexed = ensureVisualIndex({ storeUrl, items: snapshot.items, store, embedder, fetchImage })
    .then(() => undefined)
    .catch((err) => {
      console.warn('[visual index] run failed:', err instanceof Error ? err.message : err)
    })
  await withTimeout(indexed, deps.indexWaitMs ?? VISUAL_INDEX_WAIT_MS, undefined, 'visual index')

  const crops = await cropImage(media.buffer, QUERY_CROPS)
  const query = await photoQueryFrom(crops, embedder)
  return rankByImage(visualIndexRows(storeUrl, embedder.model), snapshot.items, query, {
    colorWeight: deps.colorWeight,
    excludeImageUrls: deps.excludeImageUrls,
  })
}

/**
 * Full photo match. Resolves with `matches: []` when nothing could be
 * matched; never rejects.
 */
export async function matchCataloguePhoto(args: MatchPhotoArgs): Promise<PhotoMatch> {
  const deps = args.deps ?? {}
  const timings: Record<string, number> = {}
  const started = Date.now()
  const storeUrl = args.snapshot.storeUrl
  const items = args.snapshot.items
  const empty = (description: string | null): PhotoMatch => ({
    description,
    matches: [],
    source: 'none',
    shortlist: [],
    picks: null,
    sheetJpeg: null,
    visual: [],
    timingsMs: { ...timings, total: Date.now() - started },
  })

  let t = Date.now()
  const media = await withTimeout(
    (deps.loadMedia ?? loadInboundMediaBytes)({
      mediaUrl: args.mediaUrl,
      mimeType: args.mimeType,
      metaMediaId: args.metaMediaId,
      accessToken: args.accessToken,
      timeoutMs: args.describeTimeoutMs,
    }),
    args.describeTimeoutMs,
    null,
    'photo download',
  )
  timings.download = Date.now() - t
  if (!media) return empty(null)

  // Describe gets the same 768 px copy the pick uses. A phone original costs
  // several thousand tokens per call, and the vision provider's per-minute
  // token cap is small enough that the describe and the pick cannot both fit.
  const describeImage = await photoForPick(media.buffer)
    .then((buffer) => ({ buffer, mimeType: 'image/jpeg' }))
    .catch(() => media)

  const describeWork = (async () => {
    const start = Date.now()
    try {
      return await (deps.describe ?? describeProductImage)({
        config: args.config,
        mediaUrl: args.mediaUrl,
        mimeType: args.mimeType,
        metaMediaId: args.metaMediaId,
        accessToken: args.accessToken,
        timeoutMs: args.describeTimeoutMs,
        image: describeImage,
      })
    } finally {
      timings.describe = Date.now() - start
    }
  })()

  const visualWork = (async () => {
    const start = Date.now()
    try {
      return await visualRanking({ media, snapshot: args.snapshot, deps })
    } finally {
      timings.visual = Date.now() - start
    }
  })()

  const [description, visual] = await Promise.all([
    withTimeout(describeWork, args.describeTimeoutMs, null, 'describe'),
    withTimeout(visualWork, args.visualBudgetMs ?? VISUAL_BUDGET_MS, [] as VisualMatch[], 'visual ranking'),
  ])

  if (!description) {
    console.warn(
      `[photo match] no vision description (describeMs=${timings.describe ?? 'n/a'}, visualCandidates=${visual.length})`,
    )
  }

  const textItems = description
    ? selectFromCatalogue(items, planConversation([photoTurnText(description)], { designs: args.snapshot.designs }), {
        customerTurns: [photoTurnText(description)],
      }).items.slice(0, TEXT_TOP)
    : []

  // Shortlist: colour-plausible visual groups first (the crop whose cloth is
  // closest to the photo, not the embedding-winning crop), walking past far
  // colours so they do not take a tile. Then text-tier products that are not
  // already listed and do not fail the same colour gate.
  const byKey = new Map(visual.map((v) => [v.key, v]))
  const shortlist: ShortlistEntry[] = []
  const seen = new Set<string>()
  for (const v of visual) {
    if (shortlist.length >= VISUAL_TOP) break
    if (!passesColorGate(v.colorDelta)) continue
    if (seen.has(v.key)) continue
    seen.add(v.key)
    shortlist.push({
      item: v.item,
      key: v.key,
      from: 'visual',
      imageUrl: v.colorImageUrl,
      crop: v.colorCrop,
    })
  }
  for (const item of textItems) {
    const key = groupKeyOf(item)
    if (seen.has(key)) continue
    const measured = byKey.get(key)
    if (measured && !passesColorGate(measured.colorDelta)) continue
    seen.add(key)
    shortlist.push({ item, key, from: 'text', imageUrl: null, crop: null })
  }
  const pool = shortlist.slice(0, MAX_TILES)

  t = Date.now()
  const tiles = await mapInOrder(pool, async (entry) => {
    const url = entry.imageUrl ?? imageUrlsOf(entry.item)[0] ?? null
    if (!url) return null
    const box = entry.crop ? cropBoxByName(entry.crop) : null
    const loadTile = deps.tile ?? ((u: string, c: CropBox | null) => catalogueTile(u, storeUrl, c))
    const tile = await loadTile(url, box).catch(() => null)
    return tile ? { entry, tile } : null
  })
  const ok = tiles.filter((x): x is { entry: ShortlistEntry; tile: Buffer } => x !== null)
  timings.tiles = Date.now() - t

  let picks: number[] | null = null
  let sheetJpeg: Buffer | null = null
  if (ok.length > 0) {
    t = Date.now()
    try {
      const sheet = await buildContactSheet(ok.map((o) => o.tile))
      sheetJpeg = sheet.jpeg
      const photoJpeg = await photoForPick(media.buffer)
      const pickTimeout = args.pickTimeoutMs ?? PICK_TIMEOUT_MS
      const result = await withTimeout(
        (deps.pick ?? pickFromContactSheet)({
          config: args.config,
          photoJpeg,
          sheetJpeg: sheet.jpeg,
          tileCount: sheet.tileCount,
          timeoutMs: pickTimeout,
        }),
        pickTimeout + 1_000,
        null,
        'visual pick',
      )
      picks = result ? result.picks : null
    } catch (err) {
      console.warn('[photo match] contact sheet failed:', err instanceof Error ? err.message : err)
    }
    timings.pick = Date.now() - t
  }

  const matches: CatalogueItem[] = []
  let source: MatchSource = 'none'
  if (picks !== null) {
    source = 'vision_pick'
    const keys = new Set<string>()
    for (const n of picks) {
      const entry = ok[n - 1]?.entry
      if (!entry || keys.has(entry.key)) continue
      const measured = byKey.get(entry.key)
      if (measured && !passesColorGate(measured.colorDelta)) continue
      keys.add(entry.key)
      matches.push(entry.item)
    }
  }

  return {
    description,
    matches: matches.slice(0, 3),
    source,
    shortlist: pool,
    picks,
    sheetJpeg,
    visual,
    timingsMs: { ...timings, total: Date.now() - started },
  }
}
