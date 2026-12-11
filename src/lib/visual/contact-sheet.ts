/**
 * Contact sheet for the vision pick: a 4x3 grid of numbered product
 * crops. The vision model is shown the customer photo and this sheet,
 * and answers with the matching tile numbers.
 */
import sharp from 'sharp'
import { pixelBox, type CropBox } from './crops'

export const TILE_SIZE = 256
export const SHEET_COLS = 4
export const SHEET_ROWS = 3
export const MAX_TILES = SHEET_COLS * SHEET_ROWS

/** One tile: a product crop, rendered square as JPEG. */
export async function renderTile(bytes: Buffer, box: CropBox | null): Promise<Buffer> {
  const upright = await sharp(bytes, { failOn: 'none' }).rotate().toBuffer()
  const meta = await sharp(upright).metadata()
  const width = meta.width ?? 1
  const height = meta.height ?? 1
  const px = box ? pixelBox(box, width, height) : { left: 0, top: 0, width, height }
  return sharp(upright)
    .extract(px)
    .resize(TILE_SIZE, TILE_SIZE, { fit: 'cover' })
    .jpeg({ quality: 82 })
    .toBuffer()
}

function badgeSvg(n: number): Buffer {
  return Buffer.from(
    `<svg width="${TILE_SIZE}" height="${TILE_SIZE}" xmlns="http://www.w3.org/2000/svg">` +
      `<circle cx="34" cy="34" r="28" fill="#dc2626" stroke="#ffffff" stroke-width="4"/>` +
      `<text x="34" y="45" font-family="DejaVu Sans, Arial, Helvetica, sans-serif" font-size="36" ` +
      `font-weight="700" text-anchor="middle" fill="#ffffff">${n}</text></svg>`,
  )
}

export interface ContactSheet {
  jpeg: Buffer
  width: number
  height: number
  /** Tile n (1-based) is at position n in the grid, reading left to right. */
  tileCount: number
}

export async function buildContactSheet(tiles: Buffer[]): Promise<ContactSheet> {
  if (tiles.length === 0 || tiles.length > MAX_TILES) {
    throw new Error(`contact sheet needs 1..${MAX_TILES} tiles, got ${tiles.length}`)
  }
  const composites: { input: Buffer; left: number; top: number }[] = []
  for (let i = 0; i < tiles.length; i++) {
    const input = await sharp(tiles[i], { failOn: 'none' })
      .resize(TILE_SIZE, TILE_SIZE, { fit: 'cover' })
      .composite([{ input: badgeSvg(i + 1), top: 0, left: 0 }])
      .jpeg({ quality: 85 })
      .toBuffer()
    composites.push({
      input,
      left: (i % SHEET_COLS) * TILE_SIZE,
      top: Math.floor(i / SHEET_COLS) * TILE_SIZE,
    })
  }
  const width = SHEET_COLS * TILE_SIZE
  const height = SHEET_ROWS * TILE_SIZE
  const jpeg = await sharp({
    create: { width, height, channels: 3, background: '#ffffff' },
  })
    .composite(composites)
    .jpeg({ quality: 85 })
    .toBuffer()
  return { jpeg, width, height, tileCount: tiles.length }
}
