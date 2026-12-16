import sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toCatalogueItem, type CatalogueItem } from '../woocommerce/catalogue'
import type { WooProduct } from '../woocommerce/store-api'
import { INDEX_CROPS, QUERY_CROPS, cropImage, type RgbImage } from './crops'
import { l2Normalize, type Embedder } from './embedder'
import {
  COLOR_SCALE,
  ensureVisualIndex,
  groupKeyOf,
  photoQueryFrom,
  rankByImage,
  resetVisualIndexes,
  visualIndexRows,
} from './visual-index'
import type { StoredCrop, VectorStore } from './vector-store'

const STORE = 'https://shop.example'

async function png(rgb: [number, number, number]): Promise<Buffer> {
  return sharp({ create: { width: 320, height: 240, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } } })
    .png()
    .toBuffer()
}

/** Mean-colour embedding: deterministic and cheap, enough to exercise the pipeline. */
function fakeEmbedder(model = 'fake-clip'): Embedder {
  return {
    model,
    async embed(images: RgbImage[]) {
      return images.map((image) => {
        let r = 0
        let g = 0
        let b = 0
        const n = image.width * image.height
        for (let i = 0; i < n; i++) {
          r += image.data[i * 3]
          g += image.data[i * 3 + 1]
          b += image.data[i * 3 + 2]
        }
        return l2Normalize([r / n, g / n, b / n])
      })
    },
  }
}

function memoryStore(): VectorStore & { rows: StoredCrop[]; loads: number } {
  const state = { rows: [] as StoredCrop[], loads: 0 }
  return {
    get rows() {
      return state.rows
    },
    get loads() {
      return state.loads
    },
    async load() {
      state.loads++
      return [...state.rows]
    },
    async save(_store, _model, rows) {
      state.rows.push(...rows)
    },
  }
}

function product(id: number, name: string, imageUrls: string[]): CatalogueItem {
  return toCatalogueItem({
    id,
    name,
    permalink: `${STORE}/product/${id}/`,
    priceLabel: '$165.00 AUD',
    priceAmount: 165,
    size: 'Super King',
    sizeSlug: 'super-king',
    threadCount: null,
    inStock: true,
    imageUrl: imageUrls[0] ?? null,
    imageUrls,
  } as WooProduct)
}

const SAGE_URL = `${STORE}/img/heritage-sage.png`
const GREY_URL = `${STORE}/img/heritage-grey.png`
const SAGE = [160, 180, 165] as [number, number, number]
const GREY = [180, 180, 180] as [number, number, number]

describe('visual index', () => {
  beforeEach(() => {
    resetVisualIndexes()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('embeds every crop of every image once, then reuses them', async () => {
    const images: Record<string, Buffer> = { [SAGE_URL]: await png(SAGE), [GREY_URL]: await png(GREY) }
    const fetchImage = vi.fn(async (url: string) => images[url] ?? null)
    const store = memoryStore()
    const items = [product(1, 'Heritage Motif 7-Piece Set – Sage Green', [SAGE_URL]), product(2, 'Heritage Motif 7-Piece Set – Stone Grey', [GREY_URL])]
    const embedder = fakeEmbedder()

    const first = await ensureVisualIndex({ storeUrl: STORE, items, store, embedder, fetchImage })
    expect(first).toEqual({ indexed: 2, reused: 0, failed: 0 })
    expect(store.rows).toHaveLength(2 * INDEX_CROPS.length)
    expect(fetchImage).toHaveBeenCalledTimes(2)

    const second = await ensureVisualIndex({ storeUrl: STORE, items, store, embedder, fetchImage })
    expect(second).toEqual({ indexed: 0, reused: 2, failed: 0 })
    expect(fetchImage).toHaveBeenCalledTimes(2)
    expect(visualIndexRows(STORE, embedder.model).get(SAGE_URL)).toHaveLength(INDEX_CROPS.length)
  })

  it('loads a persisted index instead of re-embedding after a restart', async () => {
    const images: Record<string, Buffer> = { [SAGE_URL]: await png(SAGE) }
    const fetchImage = vi.fn(async (url: string) => images[url] ?? null)
    const store = memoryStore()
    const items = [product(1, 'Heritage Motif 7-Piece Set – Sage Green', [SAGE_URL])]
    await ensureVisualIndex({ storeUrl: STORE, items, store, embedder: fakeEmbedder(), fetchImage })

    resetVisualIndexes()
    const stats = await ensureVisualIndex({ storeUrl: STORE, items, store, embedder: fakeEmbedder(), fetchImage })
    expect(stats.reused).toBe(1)
    expect(stats.indexed).toBe(0)
    expect(fetchImage).toHaveBeenCalledTimes(1)
    expect(store.loads).toBe(2)
  })

  it('keeps indexes for different models apart', async () => {
    const images: Record<string, Buffer> = { [SAGE_URL]: await png(SAGE) }
    const fetchImage = async (url: string) => images[url] ?? null
    const store = memoryStore()
    const items = [product(1, 'Heritage Motif 7-Piece Set – Sage Green', [SAGE_URL])]
    await ensureVisualIndex({ storeUrl: STORE, items, store, embedder: fakeEmbedder('model-a'), fetchImage })
    expect(visualIndexRows(STORE, 'model-a').size).toBe(1)
    expect(visualIndexRows(STORE, 'model-b').size).toBe(0)
  })

  it('skips an unreadable image without failing the run, and retries it later', async () => {
    const images: Record<string, Buffer> = { [SAGE_URL]: await png(SAGE) }
    const fetchImage = vi.fn(async (url: string) => images[url] ?? null)
    const store = memoryStore()
    const items = [
      product(1, 'Heritage Motif 7-Piece Set – Sage Green', [SAGE_URL]),
      product(2, 'Heritage Motif 7-Piece Set – Stone Grey', [GREY_URL]),
    ]
    const embedder = fakeEmbedder()
    const now = 1_000_000
    const first = await ensureVisualIndex({ storeUrl: STORE, items, store, embedder, fetchImage, now })
    expect(first).toEqual({ indexed: 1, reused: 0, failed: 1 })

    fetchImage.mockClear()
    const soon = await ensureVisualIndex({ storeUrl: STORE, items, store, embedder, fetchImage, now: now + 60_000 })
    expect(soon.failed).toBe(0)
    expect(fetchImage).not.toHaveBeenCalledWith(GREY_URL)

    const later = await ensureVisualIndex({ storeUrl: STORE, items, store, embedder, fetchImage, now: now + 31 * 60_000 })
    expect(fetchImage).toHaveBeenCalledWith(GREY_URL)
    expect(later.failed).toBe(1)
  })

  it('shares one run between concurrent callers', async () => {
    const images: Record<string, Buffer> = { [SAGE_URL]: await png(SAGE) }
    const fetchImage = vi.fn(async (url: string) => images[url] ?? null)
    const store = memoryStore()
    const items = [product(1, 'Heritage Motif 7-Piece Set – Sage Green', [SAGE_URL])]
    const embedder = fakeEmbedder()
    const [a, b] = await Promise.all([
      ensureVisualIndex({ storeUrl: STORE, items, store, embedder, fetchImage }),
      ensureVisualIndex({ storeUrl: STORE, items, store, embedder, fetchImage }),
    ])
    expect(a).toBe(b)
    expect(fetchImage).toHaveBeenCalledTimes(1)
  })

  it('ranks the sage ground above the stone-grey ground for a sage photo', async () => {
    const images: Record<string, Buffer> = { [SAGE_URL]: await png(SAGE), [GREY_URL]: await png(GREY) }
    const fetchImage = async (url: string) => images[url] ?? null
    const store = memoryStore()
    const items = [
      product(1, 'Heritage Motif 7-Piece Set – Sage Green', [SAGE_URL]),
      product(2, 'Heritage Motif 7-Piece Set – Stone Grey', [GREY_URL]),
    ]
    const embedder = fakeEmbedder()
    await ensureVisualIndex({ storeUrl: STORE, items, store, embedder, fetchImage })

    const photo = await cropImage(await png(SAGE), QUERY_CROPS)
    const query = await photoQueryFrom(photo, embedder)
    const ranked = rankByImage(visualIndexRows(STORE, embedder.model), items, query)

    expect(ranked).toHaveLength(2)
    expect(ranked[0].item.name).toContain('Sage Green')
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score)
    expect(ranked[0].colorSimilarity).toBeGreaterThan(ranked[1].colorSimilarity)
    expect(ranked[0].colorDelta).toBeLessThanOrEqual(COLOR_SCALE)
    expect(ranked[0].colorCrop).toBeTruthy()
  })

  it('records the closest cloth colour separately from the embedding score', async () => {
    const yellowUrl = `${STORE}/img/marigold.png`
    const images: Record<string, Buffer> = {
      [SAGE_URL]: await png(SAGE),
      [yellowUrl]: await png([240, 210, 20]),
    }
    const fetchImage = async (url: string) => images[url] ?? null
    const store = memoryStore()
    const items = [
      product(1, 'Heritage Motif 7-Piece Set – Sage Green', [SAGE_URL]),
      product(4, 'Leafora Serenity 7-Piece Set – Marigold Ember', [yellowUrl]),
    ]
    const embedder = fakeEmbedder()
    await ensureVisualIndex({ storeUrl: STORE, items, store, embedder, fetchImage })
    const query = await photoQueryFrom(await cropImage(await png(SAGE), QUERY_CROPS), embedder)
    const ranked = rankByImage(visualIndexRows(STORE, embedder.model), items, query)
    const sage = ranked.find((r) => r.item.name.includes('Sage'))
    const yellow = ranked.find((r) => r.item.name.includes('Marigold'))
    expect(sage?.colorDelta).toBeLessThanOrEqual(COLOR_SCALE)
    expect(yellow?.colorDelta).toBeGreaterThan(COLOR_SCALE)
    expect(sage?.colorCrop).toBeTruthy()
    expect(yellow?.colorImageUrl).toContain('marigold')
  })

  it('returns one entry per design and colour group', async () => {
    const images: Record<string, Buffer> = { [SAGE_URL]: await png(SAGE), [GREY_URL]: await png(GREY) }
    const fetchImage = async (url: string) => images[url] ?? null
    const store = memoryStore()
    const sageSize1 = product(1, 'Heritage Motif 7-Piece Set – Sage Green', [SAGE_URL])
    const sageSize2 = product(3, 'Heritage Motif 7-Piece Set – Sage Green', [SAGE_URL])
    const grey = product(2, 'Heritage Motif 7-Piece Set – Stone Grey', [GREY_URL])
    const items = [sageSize1, sageSize2, grey]
    const embedder = fakeEmbedder()
    await ensureVisualIndex({ storeUrl: STORE, items, store, embedder, fetchImage })
    const query = await photoQueryFrom(await cropImage(await png(SAGE), QUERY_CROPS), embedder)
    const ranked = rankByImage(visualIndexRows(STORE, embedder.model), items, query)
    expect(ranked.map((r) => r.key)).toEqual([groupKeyOf(sageSize1), groupKeyOf(grey)])
  })

  it('leaves out excluded images, so an eval can hide the source photo', async () => {
    const images: Record<string, Buffer> = { [SAGE_URL]: await png(SAGE), [GREY_URL]: await png(GREY) }
    const fetchImage = async (url: string) => images[url] ?? null
    const store = memoryStore()
    const items = [
      product(1, 'Heritage Motif 7-Piece Set – Sage Green', [SAGE_URL]),
      product(2, 'Heritage Motif 7-Piece Set – Stone Grey', [GREY_URL]),
    ]
    const embedder = fakeEmbedder()
    await ensureVisualIndex({ storeUrl: STORE, items, store, embedder, fetchImage })
    const query = await photoQueryFrom(await cropImage(await png(SAGE), QUERY_CROPS), embedder)
    const ranked = rankByImage(visualIndexRows(STORE, embedder.model), items, query, {
      excludeImageUrls: new Set([SAGE_URL]),
    })
    expect(ranked.map((r) => r.item.name)).toEqual(['Heritage Motif 7-Piece Set – Stone Grey'])
  })
})
