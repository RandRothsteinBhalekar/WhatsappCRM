import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import {
  CROP_SIZE,
  INDEX_CROPS,
  QUERY_CROPS,
  cropImage,
  deltaE,
  groundColorLab,
  pixelBox,
  rgbToLab,
  type RgbImage,
} from './crops'

async function solidPng(rgb: [number, number, number], width = 320, height = 240): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } },
  })
    .png()
    .toBuffer()
}

function flat(rgb: [number, number, number], pixels: number): RgbImage {
  const data = new Uint8ClampedArray(pixels * 3)
  for (let i = 0; i < pixels; i++) data.set(rgb, i * 3)
  return { data, width: pixels, height: 1 }
}

describe('crop boxes', () => {
  it('has six index crops and two query crops, all named and unique', () => {
    expect(INDEX_CROPS).toHaveLength(6)
    expect(new Set(INDEX_CROPS.map((c) => c.name)).size).toBe(6)
    expect(QUERY_CROPS.map((c) => c.name)).toEqual(INDEX_CROPS.map((c) => c.name))
  })

  it('turns fractional windows into pixels and clamps them to the image', () => {
    expect(pixelBox({ name: 'full', left: 0, top: 0, width: 1, height: 1 }, 100, 50)).toEqual({
      left: 0,
      top: 0,
      width: 100,
      height: 50,
    })
    expect(pixelBox({ name: 'full', left: 0.9, top: 0, width: 0.5, height: 1 }, 100, 50)).toEqual({
      left: 90,
      top: 0,
      width: 10,
      height: 50,
    })
  })
})

describe('colour', () => {
  it('converts white and black to the Lab extremes', () => {
    const [wl, wa, wb] = rgbToLab(255, 255, 255)
    expect(wl).toBeCloseTo(100, 0)
    expect(Math.abs(wa)).toBeLessThan(0.5)
    expect(Math.abs(wb)).toBeLessThan(0.5)
    expect(rgbToLab(0, 0, 0)[0]).toBeCloseTo(0, 0)
  })

  it('ignores the brightest 20% so white motifs do not lift the ground colour', () => {
    const ground: [number, number, number] = [120, 120, 120]
    const image = flat(ground, 100)
    for (let i = 80; i < 100; i++) image.data.set([255, 255, 255], i * 3)
    const lab = groundColorLab(image)
    expect(lab[0]).toBeCloseTo(rgbToLab(...ground)[0], 0)
  })

  it('averages a uniform crop instead of dropping all of it', () => {
    const lab = groundColorLab(flat([200, 80, 60], 50))
    const expected = rgbToLab(200, 80, 60)
    expect(deltaE(lab, expected)).toBeLessThan(0.5)
  })

  it('separates sage green from stone grey by chroma', () => {
    const sage = rgbToLab(160, 180, 165)
    const stone = rgbToLab(180, 180, 180)
    expect(deltaE(sage, stone)).toBeGreaterThan(3)
  })
})

describe('cropImage', () => {
  it('returns one square RGB crop per box, each with a ground colour', async () => {
    const png = await solidPng([160, 180, 165])
    const crops = await cropImage(png, INDEX_CROPS)
    expect(crops).toHaveLength(6)
    for (const c of crops) {
      expect(c.image.width).toBe(CROP_SIZE)
      expect(c.image.height).toBe(CROP_SIZE)
      expect(c.image.data.length).toBe(CROP_SIZE * CROP_SIZE * 3)
      expect(deltaE(c.lab, rgbToLab(160, 180, 165))).toBeLessThan(4)
    }
  })

  it('rejects bytes that are not an image', async () => {
    await expect(cropImage(Buffer.from('not an image'), QUERY_CROPS)).rejects.toThrow()
  })
})
