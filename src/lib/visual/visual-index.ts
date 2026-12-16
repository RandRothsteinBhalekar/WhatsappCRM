/**
 * In-memory visual index over catalogue images, persisted through a
 * VectorStore so a restart only re-embeds what is missing.
 *
 * Indexing is single-flight per (store, model): concurrent callers share
 * one run. Ranking compares a customer photo's crops with every indexed
 * crop and scores each design + colour group by its best pair. Each pair
 * adds cosine similarity to a weighted colour similarity, so a sage-green
 * ground and a stone-grey ground with the same motif stay apart.
 */
import type { CatalogueItem } from '../woocommerce/catalogue'
import { INDEX_CROPS, deltaE, type CropName, type Lab, type RgbImage, cropImage } from './crops'
import type { Embedder } from './embedder'
import type { StoredCrop, VectorStore } from './vector-store'

/** Gap between two Lab colours that counts as "completely different". */
export const COLOR_SCALE = 30
/**
 * Colour is stored and measured, but not added to the visual score by default.
 * In the live sweep any weight above zero hurt: a customer's colour reading
 * under room light is noisier than the gap between designs. Colourway choice
 * is left to the vision pick, which sees the colour.
 */
export const DEFAULT_COLOR_WEIGHT = 0
const FAILED_RETRY_MS = 30 * 60 * 1000

export interface IndexedCrop {
  crop: CropName
  embedding: Float32Array
  lab: Lab
}

type ImageRows = Map<string, IndexedCrop[]>

interface StoreIndex {
  rows: ImageRows
  loaded: boolean
  failedAt: Map<string, number>
  inflight: Promise<IndexStats> | null
}

export interface IndexStats {
  indexed: number
  reused: number
  failed: number
}

const registry = new Map<string, StoreIndex>()

function registryKey(storeUrl: string, model: string): string {
  return `${storeUrl}|${model}`
}

function entryFor(storeUrl: string, model: string): StoreIndex {
  const key = registryKey(storeUrl, model)
  let entry = registry.get(key)
  if (!entry) {
    entry = { rows: new Map(), loaded: false, failedAt: new Map(), inflight: null }
    registry.set(key, entry)
  }
  return entry
}

/** Design + colour: the unit a customer means by "this product". */
export function groupKeyOf(item: CatalogueItem): string {
  return `${item.design.toLowerCase()}::${(item.colorName ?? '').toLowerCase()}`
}

export function imageUrlsOf(item: CatalogueItem): string[] {
  const urls = item.imageUrls && item.imageUrls.length > 0 ? item.imageUrls : []
  if (urls.length > 0) return urls
  return item.imageUrl ? [item.imageUrl] : []
}

function isComplete(crops: IndexedCrop[] | undefined): boolean {
  if (!crops) return false
  const names = new Set(crops.map((c) => c.crop))
  return INDEX_CROPS.every((c) => names.has(c.name))
}

export interface EnsureIndexArgs {
  storeUrl: string
  items: CatalogueItem[]
  store: VectorStore
  embedder: Embedder
  fetchImage: (url: string) => Promise<Buffer | null>
  concurrency?: number
  now?: number
}

/**
 * Make sure every image on `items` has all index crops embedded.
 * Images already indexed are reused; failed images are retried after 30 minutes.
 */
export function ensureVisualIndex(args: EnsureIndexArgs): Promise<IndexStats> {
  const entry = entryFor(args.storeUrl, args.embedder.model)
  if (entry.inflight) return entry.inflight

  const run = runIndex(entry, args)
  entry.inflight = run.finally(() => {
    entry.inflight = null
  })
  return entry.inflight
}

async function runIndex(entry: StoreIndex, args: EnsureIndexArgs): Promise<IndexStats> {
  const { storeUrl, items, store, embedder } = args
  const model = embedder.model
  if (!entry.loaded) {
    const stored = await store.load(storeUrl, model)
    addStored(entry.rows, stored)
    entry.loaded = true
  }

  const now = args.now ?? Date.now()
  const urls = [...new Set(items.flatMap(imageUrlsOf))]
  const missing = urls.filter((url) => {
    if (isComplete(entry.rows.get(url))) return false
    const failed = entry.failedAt.get(url)
    return failed == null || now - failed > FAILED_RETRY_MS
  })

  let indexed = 0
  let failed = 0
  await mapLimit(missing, args.concurrency ?? 2, async (url) => {
    try {
      const bytes = await args.fetchImage(url)
      if (!bytes) throw new Error('no image bytes')
      const crops = await cropImage(bytes, INDEX_CROPS)
      const vectors = await embedder.embed(crops.map((c) => c.image))
      const rows: StoredCrop[] = crops.map((c, i) => ({
        imageUrl: url,
        crop: c.box.name,
        embedding: vectors[i],
        lab: c.lab,
      }))
      await store.save(storeUrl, model, rows)
      entry.rows.set(
        url,
        rows.map((r) => ({
          crop: r.crop as CropName,
          embedding: Float32Array.from(r.embedding),
          lab: r.lab,
        })),
      )
      entry.failedAt.delete(url)
      indexed++
    } catch (err) {
      failed++
      entry.failedAt.set(url, now)
      console.warn('[visual index] skipped image:', url, err instanceof Error ? err.message : err)
    }
  })

  return { indexed, reused: urls.length - missing.length, failed }
}

function addStored(rows: ImageRows, stored: StoredCrop[]): void {
  for (const row of stored) {
    const list = rows.get(row.imageUrl) ?? []
    list.push({
      crop: row.crop as CropName,
      embedding: Float32Array.from(row.embedding),
      lab: row.lab,
    })
    rows.set(row.imageUrl, list)
  }
}

/** Current in-memory rows for a store and model (empty until ensured). */
export function visualIndexRows(storeUrl: string, model: string): ImageRows {
  return registry.get(registryKey(storeUrl, model))?.rows ?? new Map()
}

export function visualIndexSize(storeUrl: string, model: string): number {
  let n = 0
  for (const crops of visualIndexRows(storeUrl, model).values()) {
    if (isComplete(crops)) n++
  }
  return n
}

export interface PhotoCrop {
  crop: CropName
  embedding: number[]
  lab: Lab
}

export interface PhotoQuery {
  crops: PhotoCrop[]
}

/** Embed the customer photo's crops with the same model as the index. */
export async function photoQueryFrom(
  crops: { box: { name: CropName }; image: RgbImage; lab: Lab }[],
  embedder: Embedder,
): Promise<PhotoQuery> {
  const vectors = await embedder.embed(crops.map((c) => c.image))
  return {
    crops: crops.map((c, i) => ({ crop: c.box.name, embedding: vectors[i], lab: c.lab })),
  }
}

export interface VisualMatch {
  key: string
  item: CatalogueItem
  /** Image and crop of the best embedding pair. Colour is not part of this score. */
  imageUrl: string
  crop: CropName
  score: number
  similarity: number
  colorSimilarity: number
  /** Smallest deltaE across crop pairs. Independent of the embedding-winning pair. */
  colorDelta: number
  /** Crop with that smallest deltaE. This is the tile the vision model should see. */
  colorCrop: CropName
  colorImageUrl: string
}

/** True when the closest crop is not a different ground colour. */
export function passesColorGate(delta: number): boolean {
  return delta <= COLOR_SCALE
}

export interface RankOptions {
  excludeImageUrls?: Set<string>
  colorWeight?: number
}

/**
 * Rank design + colour groups by their best catalogue crop against the
 * photo. Returns one entry per group, best first.
 */
export function rankByImage(
  rows: ImageRows,
  items: CatalogueItem[],
  query: PhotoQuery,
  opts: RankOptions = {},
): VisualMatch[] {
  const weight = opts.colorWeight ?? DEFAULT_COLOR_WEIGHT
  const best = new Map<string, VisualMatch>()

  for (const item of items) {
    const key = groupKeyOf(item)
    for (const url of imageUrlsOf(item)) {
      if (opts.excludeImageUrls?.has(url)) continue
      const crops = rows.get(url)
      if (!crops) continue
      for (const q of query.crops) {
        for (const r of crops) {
          const similarity = dot(q.embedding, r.embedding)
          const delta = deltaE(q.lab, r.lab)
          const colorSimilarity = Math.max(0, 1 - delta / COLOR_SCALE)
          const score = similarity + weight * colorSimilarity
          const current = best.get(key)
          if (!current) {
            best.set(key, {
              key,
              item,
              imageUrl: url,
              crop: r.crop,
              score,
              similarity,
              colorSimilarity,
              colorDelta: delta,
              colorCrop: r.crop,
              colorImageUrl: url,
            })
            continue
          }
          // The first item of the group stays; a later size must not replace it.
          if (score > current.score) {
            current.imageUrl = url
            current.crop = r.crop
            current.score = score
            current.similarity = similarity
            current.colorSimilarity = colorSimilarity
          }
          if (delta < current.colorDelta) {
            current.colorDelta = delta
            current.colorCrop = r.crop
            current.colorImageUrl = url
          }
        }
      }
    }
  }

  return [...best.values()].sort((a, b) => b.score - a.score)
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let sum = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) sum += a[i] * b[i]
  return sum
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next++]
      await fn(item)
    }
  })
  await Promise.all(workers)
}

/** Test hook: forget all in-memory indexes. */
export function resetVisualIndexes(): void {
  registry.clear()
}
