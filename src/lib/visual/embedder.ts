/**
 * Local image embeddings (SigLIP by default) through transformers.js.
 *
 * The model is loaded lazily and only on the server, the first time a
 * photo or catalogue image needs embedding. Weights are cached under
 * VISUAL_MODEL_DIR (default ./data/models).
 */
import path from 'node:path'
import type { RgbImage } from './crops'

export const DEFAULT_VISUAL_MODEL = 'Xenova/siglip-base-patch16-224'

export function visualModelId(): string {
  return process.env.VISUAL_EMBED_MODEL?.trim() || DEFAULT_VISUAL_MODEL
}

export interface Embedder {
  /** Model id; part of the index key so models never mix. */
  model: string
  /** One L2-normalised vector per image, in order. */
  embed(images: RgbImage[]): Promise<number[][]>
}

export function l2Normalize(values: ArrayLike<number>): number[] {
  let norm = 0
  for (let i = 0; i < values.length; i++) norm += values[i] * values[i]
  norm = Math.sqrt(norm) || 1
  const out = new Array<number>(values.length)
  for (let i = 0; i < values.length; i++) out[i] = values[i] / norm
  return out
}

let shared: Promise<Embedder> | null = null

/** One process-wide embedder for the configured model. */
export function getDefaultEmbedder(): Promise<Embedder> {
  shared ??= createTransformersEmbedder(visualModelId()).catch((err) => {
    shared = null
    throw err
  })
  return shared
}

async function createTransformersEmbedder(model: string): Promise<Embedder> {
  const tf = await import('@huggingface/transformers')
  tf.env.cacheDir = process.env.VISUAL_MODEL_DIR?.trim() || path.join(process.cwd(), 'data', 'models')
  const extractor = await tf.pipeline('image-feature-extraction', model)
  // SigLIP vision encoders return patch tokens with no CLS token; pooler_output
  // is their pooled image vector. CLIP already returns its projected [1, 512].
  const usePool = /siglip/i.test(model)

  return {
    model,
    async embed(images) {
      const vectors: number[][] = []
      for (const image of images) {
        const raw = new tf.RawImage(image.data, image.width, image.height, 3)
        const tensor = await (usePool ? extractor(raw, { pool: true }) : extractor(raw))
        const dims = tensor.dims
        const data = tensor.data as Float32Array
        // Pooled output is [1, D]. Hidden states are [1, tokens, D]: use the CLS token.
        const dim = dims[dims.length - 1]
        const vector = dims.length === 3 ? data.subarray(0, dim) : data
        vectors.push(l2Normalize(vector))
      }
      return vectors
    },
  }
}
