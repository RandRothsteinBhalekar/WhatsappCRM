/**
 * Image crops and colour for visual product matching.
 *
 * Catalogue photos are room shots of a whole bed. Customer photos are
 * close-ups of the fabric. The index therefore stores the whole image,
 * a centre crop, and four duvet-area close-ups; a query is matched
 * against all of them.
 */
import sharp from 'sharp'

/** Edge length of every crop fed to the embedding model. */
export const CROP_SIZE = 224

export type CropName =
  | 'full'
  | 'centre'
  | 'duvet_tl'
  | 'duvet_tr'
  | 'duvet_bl'
  | 'duvet_br'

/** Crop window as fractions of the source image (0..1). */
export interface CropBox {
  name: CropName
  left: number
  top: number
  width: number
  height: number
}

export const INDEX_CROPS: CropBox[] = [
  { name: 'full', left: 0, top: 0, width: 1, height: 1 },
  { name: 'centre', left: 0.15, top: 0.15, width: 0.7, height: 0.7 },
  { name: 'duvet_tl', left: 0, top: 0, width: 0.6, height: 0.6 },
  { name: 'duvet_tr', left: 0.4, top: 0, width: 0.6, height: 0.6 },
  { name: 'duvet_bl', left: 0, top: 0.4, width: 0.6, height: 0.6 },
  { name: 'duvet_br', left: 0.4, top: 0.4, width: 0.6, height: 0.6 },
]

/**
 * Crops taken from a customer photo. All six: a close-up can show any part of
 * the bedding, and matching all six beat full + centre in the live sweep
 * (see the photo-match eval report).
 */
export const QUERY_CROPS: CropBox[] = INDEX_CROPS

export function cropBoxByName(name: string): CropBox | null {
  return INDEX_CROPS.find((c) => c.name === name) ?? null
}

export interface PixelBox {
  left: number
  top: number
  width: number
  height: number
}

/** Turn a fractional crop window into integer pixels, clamped to the image. */
export function pixelBox(box: CropBox, imageWidth: number, imageHeight: number): PixelBox {
  const left = Math.min(imageWidth - 1, Math.max(0, Math.round(box.left * imageWidth)))
  const top = Math.min(imageHeight - 1, Math.max(0, Math.round(box.top * imageHeight)))
  const width = Math.max(1, Math.min(imageWidth - left, Math.round(box.width * imageWidth)))
  const height = Math.max(1, Math.min(imageHeight - top, Math.round(box.height * imageHeight)))
  return { left, top, width, height }
}

export interface RgbImage {
  data: Uint8ClampedArray
  width: number
  height: number
}

/** CIE Lab colour, D65 white point. */
export type Lab = [number, number, number]

function srgbToLinear(c: number): number {
  const v = c / 255
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
}

export function rgbToLab(r: number, g: number, b: number): Lab {
  const R = srgbToLinear(r)
  const G = srgbToLinear(g)
  const B = srgbToLinear(b)
  const X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047
  const Y = R * 0.2126 + G * 0.7152 + B * 0.0722
  const Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116)
  const fx = f(X)
  const fy = f(Y)
  const fz = f(Z)
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)]
}

/**
 * Average ground colour of a crop. The brightest 20% of pixels are
 * dropped first, because light printed motifs (white damask, cream
 * florals) would otherwise pull the average away from the cloth colour.
 */
export function groundColorLab(image: RgbImage): Lab {
  const count = image.width * image.height
  const L = new Float32Array(count)
  const A = new Float32Array(count)
  const B = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const [l, a, b] = rgbToLab(image.data[i * 3], image.data[i * 3 + 1], image.data[i * 3 + 2])
    L[i] = l
    A[i] = a
    B[i] = b
  }
  const sorted = Float32Array.from(L).sort()
  const cutoff = sorted[Math.min(count - 1, Math.floor(count * 0.8))]
  let sumL = 0
  let sumA = 0
  let sumB = 0
  let n = 0
  for (let i = 0; i < count; i++) {
    if (L[i] >= cutoff) continue
    sumL += L[i]
    sumA += A[i]
    sumB += B[i]
    n++
  }
  // Uniform crops (every pixel at the cutoff) keep every pixel.
  if (n === 0) {
    for (let i = 0; i < count; i++) {
      sumL += L[i]
      sumA += A[i]
      sumB += B[i]
    }
    n = count
  }
  return [sumL / n, sumA / n, sumB / n]
}

/** Straight-line distance between two Lab colours (CIE76 delta E). */
export function deltaE(a: Lab, b: Lab): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

export interface CroppedImage {
  box: CropBox
  image: RgbImage
  lab: Lab
}

/**
 * Decode the image once, then cut and resize every requested crop to
 * CROP_SIZE square RGB. Auto-rotates from EXIF so phone photos are upright.
 */
export async function cropImage(bytes: Buffer, boxes: CropBox[]): Promise<CroppedImage[]> {
  const upright = await sharp(bytes, { failOn: 'none' }).rotate().toBuffer()
  const meta = await sharp(upright).metadata()
  const width = meta.width ?? 0
  const height = meta.height ?? 0
  if (width < 2 || height < 2) throw new Error('image has no readable size')

  const out: CroppedImage[] = []
  for (const box of boxes) {
    const px = pixelBox(box, width, height)
    const raw = await sharp(upright)
      .extract(px)
      .resize(CROP_SIZE, CROP_SIZE, { fit: 'cover' })
      .removeAlpha()
      .raw()
      .toBuffer()
    const image: RgbImage = {
      data: new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength),
      width: CROP_SIZE,
      height: CROP_SIZE,
    }
    out.push({ box, image, lab: groundColorLab(image) })
  }
  return out
}
