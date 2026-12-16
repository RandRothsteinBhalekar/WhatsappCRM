import sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildSnapshot, type CatalogueSnapshot } from '../woocommerce/catalogue'
import type { WooProduct } from '../woocommerce/store-api'
import { renderTile } from '../visual/contact-sheet'
import { l2Normalize, type Embedder } from '../visual/embedder'
import { COLOR_SCALE, resetVisualIndexes } from '../visual/visual-index'
import type { StoredCrop, VectorStore } from '../visual/vector-store'
import type { RgbImage } from '../visual/crops'
import type { AiConfig } from './types'
import type { PickArgs } from './visual-rerank'
import { matchCataloguePhoto, photoTurnText, type MatchDeps } from './photo-match'

const STORE = 'https://shop.example'
const SAGE_URL = `${STORE}/img/heritage-sage.png`
const GREY_URL = `${STORE}/img/heritage-grey.png`
const SLATE_URL = `${STORE}/img/urban-slate.png`
const SAGE = [160, 180, 165] as [number, number, number]
const GREY = [180, 180, 180] as [number, number, number]
const SLATE = [120, 125, 135] as [number, number, number]

async function png(rgb: [number, number, number]): Promise<Buffer> {
  return sharp({ create: { width: 320, height: 240, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } } })
    .png()
    .toBuffer()
}

function fakeEmbedder(): Embedder {
  return {
    model: 'fake-clip',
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

function memoryStore(): VectorStore {
  const rows: StoredCrop[] = []
  return {
    async load() {
      return [...rows]
    },
    async save(_s, _m, next) {
      rows.push(...next)
    },
  }
}

function product(id: number, name: string, imageUrl: string): WooProduct {
  return {
    id,
    name,
    permalink: `${STORE}/product/${id}/`,
    priceLabel: '$165.00 AUD',
    priceAmount: 165,
    size: 'Super King',
    sizeSlug: 'super-king',
    threadCount: null,
    inStock: true,
    imageUrl,
    imageUrls: [imageUrl],
  }
}

const config = { provider: 'openai_compatible', model: 'vision-test', apiKey: 'k' } as AiConfig

function snapshotOf(products: WooProduct[]): CatalogueSnapshot {
  return buildSnapshot(STORE, products, 0)
}

const CATALOGUE = [
  product(1, 'Heritage Motif 7-Piece Set – Sage Green', SAGE_URL),
  product(2, 'Heritage Motif 7-Piece Set – Stone Grey', GREY_URL),
  product(3, 'Urban Damask Stripe 3-Piece Quilt Cover Set – Slate Whisper', SLATE_URL),
]

async function depsFor(opts: {
  images?: Record<string, Buffer>
  pick?: MatchDeps['pick']
  describe?: MatchDeps['describe']
  loadMedia?: MatchDeps['loadMedia']
  colorWeight?: number
}): Promise<MatchDeps> {
  const images = opts.images ?? {
    [SAGE_URL]: await png(SAGE),
    [GREY_URL]: await png(GREY),
    [SLATE_URL]: await png(SLATE),
  }
  const photo = await png(SAGE)
  return {
    embedder: fakeEmbedder(),
    store: memoryStore(),
    fetchImage: async (url) => images[url] ?? null,
    tile: async (url) => {
      const source = images[url]
      return source ? renderTile(source, null) : null
    },
    loadMedia: opts.loadMedia ?? (async () => ({ buffer: photo, mimeType: 'image/png' })),
    describe:
      opts.describe ?? (async () => 'Type: bedsheet set; Colour: grey; Pattern: white damask'),
    pick: opts.pick ?? (async () => null),
    colorWeight: opts.colorWeight,
  }
}

function args(deps: MatchDeps, snapshot = snapshotOf(CATALOGUE)) {
  return {
    config,
    snapshot,
    mediaUrl: '/api/media/chat-media/a/x.png',
    mimeType: 'image/png',
    metaMediaId: null,
    accessToken: null,
    describeTimeoutMs: 5_000,
    deps,
  }
}

describe('matchCataloguePhoto', () => {
  beforeEach(() => {
    resetVisualIndexes()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('asks the vision model to pick from the shortlist, and uses the pick', async () => {
    const pick = vi.fn(async (_args: PickArgs) => ({ picks: [1] }))
    const result = await matchCataloguePhoto(args(await depsFor({ pick })))

    expect(result.source).toBe('vision_pick')
    expect(result.matches.map((m) => m.name)).toEqual(['Heritage Motif 7-Piece Set – Sage Green'])
    expect(pick).toHaveBeenCalledTimes(1)
    const sent = pick.mock.calls[0][0] as { tileCount: number; photoJpeg: Buffer; sheetJpeg: Buffer }
    expect(sent.tileCount).toBe(result.shortlist.length)
    expect(sent.photoJpeg.length).toBeGreaterThan(0)
    expect(sent.sheetJpeg.length).toBeGreaterThan(0)
  })

  it('keeps several picks in order and drops duplicates', async () => {
    const result = await matchCataloguePhoto(args(await depsFor({ pick: async () => ({ picks: [2, 1, 2] }) })))
    expect(result.matches.map((m) => m.name)).toEqual([
      result.shortlist[1].item.name,
      result.shortlist[0].item.name,
    ])
    expect(result.matches).toHaveLength(2)
  })

  it('puts the visually closest product in the shortlist first', async () => {
    const result = await matchCataloguePhoto(args(await depsFor({})))
    expect(result.visual[0].item.name).toContain('Sage Green')
    expect(result.shortlist[0].item.name).toContain('Sage Green')
    expect(result.shortlist[0].from).toBe('visual')
  })

  it('keeps a far ground colour off the sheet and out of the pick', async () => {
    const yellowUrl = `${STORE}/img/marigold.png`
    const yellow = [240, 210, 20] as [number, number, number]
    const images = {
      [SAGE_URL]: await png(SAGE),
      [GREY_URL]: await png(GREY),
      [SLATE_URL]: await png(SLATE),
      [yellowUrl]: await png(yellow),
    }
    const snapshot = snapshotOf([
      ...CATALOGUE,
      product(4, 'Leafora Serenity 7-Piece Set – Marigold Ember', yellowUrl),
    ])
    const pick = vi.fn(async (sent: PickArgs) => ({
      picks: Array.from({ length: sent.tileCount }, (_, i) => i + 1),
    }))
    const result = await matchCataloguePhoto(args(await depsFor({ images, pick }), snapshot))
    const names = result.shortlist.map((s) => s.item.name)
    expect(names).not.toContain('Leafora Serenity 7-Piece Set – Marigold Ember')
    expect(result.matches.map((m) => m.name)).not.toContain('Leafora Serenity 7-Piece Set – Marigold Ember')
    const far = result.visual.find((v) => v.item.name.includes('Marigold'))
    expect(far?.colorDelta).toBeGreaterThan(COLOR_SCALE)
    expect(result.shortlist[0]?.crop).toBeTruthy()
  })

  it('with no pick, names no product even when the visual leader is clear', async () => {
    const result = await matchCataloguePhoto(args(await depsFor({ pick: async () => null })))
    expect(result.picks).toBeNull()
    expect(result.visual[0].item.name).toContain('Sage Green')
    // The ranking still orders the shortlist for the pick, but similarity alone names nothing.
    expect(result.shortlist[0].item.name).toContain('Sage Green')
    expect(result.source).toBe('none')
    expect(result.matches).toEqual([])
  })

  it('with no pick and no clear lead, returns no match', async () => {
    const same = await png(SAGE)
    const images = { [SAGE_URL]: same, [GREY_URL]: same, [SLATE_URL]: same }
    const snapshot = snapshotOf([
      product(1, 'Heritage Motif 7-Piece Set – Sage Green', SAGE_URL),
      product(2, 'Heritage Motif 7-Piece Set – Stone Grey', GREY_URL),
    ])
    const result = await matchCataloguePhoto(args(await depsFor({ images, pick: async () => null }), snapshot))
    expect(result.source).toBe('none')
    expect(result.matches).toEqual([])
  })

  it('an explicit "none" from the model means no visual match, even with a clear lead', async () => {
    const result = await matchCataloguePhoto(args(await depsFor({ pick: async () => ({ picks: [] }) })))
    expect(result.source).toBe('vision_pick')
    expect(result.matches).toEqual([])
  })

  it('still matches when the description fails', async () => {
    const result = await matchCataloguePhoto(
      args(await depsFor({ describe: async () => null, pick: async () => ({ picks: [1] }) })),
    )
    expect(result.description).toBeNull()
    expect(result.matches.map((m) => m.name)).toEqual(['Heritage Motif 7-Piece Set – Sage Green'])
  })

  it('returns nothing, without throwing, when the photo cannot be downloaded', async () => {
    const describe = vi.fn(async () => 'should not run')
    const result = await matchCataloguePhoto(args(await depsFor({ loadMedia: async () => null, describe })))
    expect(result).toMatchObject({ description: null, matches: [], source: 'none' })
    expect(describe).not.toHaveBeenCalled()
  })

  it('reports how long each stage took', async () => {
    const result = await matchCataloguePhoto(args(await depsFor({ pick: async () => ({ picks: [1] }) })))
    expect(result.timingsMs.total).toBeGreaterThanOrEqual(0)
    expect(result.timingsMs).toHaveProperty('visual')
    expect(result.timingsMs).toHaveProperty('pick')
  })
})

describe('photoTurnText', () => {
  it('uses the same photo turn shape the planner reads', () => {
    expect(photoTurnText('Type: bedsheet set; Colour: grey-green; Pattern: white damask')).toBe(
      'Customer sent a product photo. [Photo looks like: Type: bedsheet set; Colour: grey-green; Pattern: white damask]',
    )
  })
})
