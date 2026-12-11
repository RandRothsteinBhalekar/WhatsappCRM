/**
 * Persistence for the visual index (catalogue_image_vectors).
 * The in-memory index in visual-index.ts is the read path; this is
 * where it survives a restart.
 */
import { sql as getSql } from '@/lib/db/client'
import type { Lab } from './crops'

export interface StoredCrop {
  imageUrl: string
  crop: string
  embedding: number[]
  lab: Lab
}

export interface VectorStore {
  load(storeUrl: string, model: string): Promise<StoredCrop[]>
  save(storeUrl: string, model: string, rows: StoredCrop[]): Promise<void>
}

function parseList(text: string | null): number[] {
  if (!text) return []
  return text.split(',').map((n) => Number(n))
}

function toPgArray(values: number[]): string {
  return `{${values.join(',')}}`
}

export function postgresVectorStore(): VectorStore {
  return {
    async load(storeUrl, model) {
      const db = getSql()
      const rows = await db<
        { image_url: string; crop: string; emb: string | null; lab: string | null }[]
      >`
        SELECT image_url, crop,
               array_to_string(embedding, ',') AS emb,
               array_to_string(color_lab, ',') AS lab
          FROM catalogue_image_vectors
         WHERE store_url = ${storeUrl} AND model = ${model}
      `
      return rows.map((r) => {
        const lab = parseList(r.lab)
        return {
          imageUrl: r.image_url,
          crop: r.crop,
          embedding: parseList(r.emb),
          lab: [lab[0] ?? 0, lab[1] ?? 0, lab[2] ?? 0],
        }
      })
    },

    async save(storeUrl, model, rows) {
      if (rows.length === 0) return
      const db = getSql()
      await db.begin(async (tx) => {
        for (const row of rows) {
          await tx`
            INSERT INTO catalogue_image_vectors
              (store_url, image_url, model, crop, embedding, color_lab)
            VALUES (
              ${storeUrl}, ${row.imageUrl}, ${model}, ${row.crop},
              ${toPgArray(row.embedding)}::real[], ${toPgArray(row.lab)}::real[]
            )
            ON CONFLICT (store_url, image_url, model, crop)
            DO UPDATE SET embedding = EXCLUDED.embedding, color_lab = EXCLUDED.color_lab
          `
        }
      })
    },
  }
}
