import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { INDEX_CROPS } from './crops'
import { MAX_TILES, TILE_SIZE, buildContactSheet, renderTile } from './contact-sheet'

async function tile(rgb: [number, number, number]): Promise<Buffer> {
  return sharp({ create: { width: 300, height: 200, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } } })
    .jpeg()
    .toBuffer()
}

describe('buildContactSheet', () => {
  it('lays out up to 12 tiles in a 4x3 grid of 256px cells', async () => {
    const tiles = await Promise.all(Array.from({ length: 12 }, (_, i) => tile([i * 20, 100, 100])))
    const sheet = await buildContactSheet(tiles)
    expect(MAX_TILES).toBe(12)
    expect(sheet.width).toBe(4 * TILE_SIZE)
    expect(sheet.height).toBe(3 * TILE_SIZE)
    expect(sheet.tileCount).toBe(12)
    const meta = await sharp(sheet.jpeg).metadata()
    expect(meta.width).toBe(1024)
    expect(meta.height).toBe(768)
  })

  it('accepts a partial grid', async () => {
    const sheet = await buildContactSheet([await tile([10, 10, 10]), await tile([200, 200, 200])])
    expect(sheet.tileCount).toBe(2)
  })

  it('refuses an empty or oversized sheet', async () => {
    const one = await tile([1, 2, 3])
    await expect(buildContactSheet([])).rejects.toThrow(/1\.\.12/)
    await expect(buildContactSheet(Array.from({ length: 13 }, () => one))).rejects.toThrow(/1\.\.12/)
  })
})

describe('renderTile', () => {
  it('renders a square tile for a crop and for the full image', async () => {
    const source = await tile([160, 180, 165])
    const full = await sharp(await renderTile(source, null)).metadata()
    expect([full.width, full.height]).toEqual([TILE_SIZE, TILE_SIZE])
    const cropped = await sharp(await renderTile(source, INDEX_CROPS[2])).metadata()
    expect([cropped.width, cropped.height]).toEqual([TILE_SIZE, TILE_SIZE])
  })
})
