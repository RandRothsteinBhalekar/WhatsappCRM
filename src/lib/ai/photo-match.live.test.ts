import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { sql } from '@/lib/db/client'
import { fetchCatalogueImage } from '@/lib/visual/image-fetch'
import { cropImage, INDEX_CROPS, QUERY_CROPS, type CropBox } from '@/lib/visual/crops'
import { getDefaultEmbedder, visualModelId, type Embedder } from '@/lib/visual/embedder'
import { postgresVectorStore } from '@/lib/visual/vector-store'
import {
  ensureVisualIndex,
  groupKeyOf,
  imageUrlsOf,
  photoQueryFrom,
  rankByImage,
  visualIndexRows,
} from '@/lib/visual/visual-index'
import { formatMatchLine } from '@/lib/woocommerce/photo-match-line'
import { planConversation } from '@/lib/woocommerce/query-planner'
import { loadAccountCatalogue, selectFromCatalogue } from '@/lib/woocommerce/retrieve-products'
import type { CatalogueItem, CatalogueSnapshot, ProductType } from '@/lib/woocommerce/catalogue'
import { composeGroundedReply } from './compose-reply'
import { loadAiConfig } from './config'
import { matchCataloguePhoto, photoTurnText, type PhotoMatch } from './photo-match'
import type { AiConfig } from './types'

/**
 * Live visual-matching evaluation. Real store, real database, real local
 * image model, real vision provider. Opt-in:
 *
 *   PHOTO_EVAL_LIVE=1 npx vitest run --config vitest.live.config.ts src/lib/ai/photo-match.live.test.ts
 *
 * Optional: PHOTO_EVAL_SEED, PHOTO_EVAL_CASES (default 40), PHOTO_EVAL_API_KEY
 * (overrides the account's stored provider key for this run only),
 * PHOTO_EVAL_SWEEP=1 (run the whole-catalogue similarity sweep; off by default),
 * PHOTO_EVAL_RETRY_ATTEMPTS (default 2: tries per photo before the run stops on a rate limit),
 * PHOTO_EVAL_PACE_MS (default 55000: one case is a describe plus a pick, about
 * 5,000 input tokens, and Groq's free tier allows 7,000 per minute),
 * VISUAL_EMBED_MODEL (CLIP by default; set to Xenova/dinov2-small to compare).
 *
 * Writes data/eval/photo-match-<run>.json and .md, plus the photo and
 * contact sheet for every miss.
 */

const enabled = process.env.PHOTO_EVAL_LIVE === '1'
const SEED = Number(process.env.PHOTO_EVAL_SEED ?? 20261202)
const CASES = Number(process.env.PHOTO_EVAL_CASES ?? 40)
const PACE_MS = Number(process.env.PHOTO_EVAL_PACE_MS ?? 55_000)
/** The whole-catalogue similarity sweep makes no AI calls but takes minutes; opt in. */
const SWEEP = process.env.PHOTO_EVAL_SWEEP === '1'
const DESCRIBE_TIMEOUT_MS = 30_000
const RUN_ID = new Date().toISOString().replace(/[:.]/g, '-')
const OUT_DIR = path.join(process.cwd(), 'data', 'eval')
const DAMASK_FIXTURE = path.join(process.cwd(), 'src', 'lib', 'ai', '__fixtures__', 'photos', 'damask-sage-green.jpg')

/** Scoring variants compared in the sweep. The first is the shipped default. */
const FULL_AND_CENTRE: CropBox[] = INDEX_CROPS.filter((c) => c.name === 'full' || c.name === 'centre')
const VARIANTS: { name: string; queryCrops: CropBox[]; colorWeight: number }[] = [
  { name: 'shipped default: six query crops, colour weight 0', queryCrops: QUERY_CROPS, colorWeight: 0 },
  { name: 'two query crops (full + centre), colour weight 0', queryCrops: FULL_AND_CENTRE, colorWeight: 0 },
  { name: 'six query crops, colour weight 0.02', queryCrops: QUERY_CROPS, colorWeight: 0.02 },
  { name: 'six query crops, colour weight 0.5 (first version)', queryCrops: QUERY_CROPS, colorWeight: 0.5 },
]

const TARGET_TOP12 = 0.95
const TARGET_TOP1 = 0.8
const TARGET_TOP3 = 0.9

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The provider's rate limit (429) makes the describe step come back empty. The
 * plan says to wait out the limit and try again, not to record the case as a
 * miss, so an empty describe is retried after a pause.
 */
const RETRY_WAIT_MS = Number(process.env.PHOTO_EVAL_RETRY_WAIT_MS ?? 60_000)
const RETRY_ATTEMPTS = Number(process.env.PHOTO_EVAL_RETRY_ATTEMPTS ?? 2)
/** A call is incomplete when the describe failed, or the pick failed after a sheet was built. */
function incomplete(result: Awaited<ReturnType<typeof matchCataloguePhoto>>): boolean {
  if (!result.description) return true
  return result.sheetJpeg !== null && result.picks === null
}
async function matchWithRetry(
  run: () => ReturnType<typeof matchCataloguePhoto>,
  label: string,
): ReturnType<typeof matchCataloguePhoto> {
  for (let attempt = 1; ; attempt++) {
    const result = await run()
    if (!incomplete(result)) return result
    if (attempt >= RETRY_ATTEMPTS) {
      throw new Error(`${label}: provider still rate-limited after ${RETRY_ATTEMPTS} attempts`)
    }
    console.log(`[eval] ${label}: provider call failed (rate limit?), waiting ${RETRY_WAIT_MS / 1000}s (attempt ${attempt})`)
    await sleep(RETRY_WAIT_MS)
  }
}

/**
 * A customer-style close-up: a centre-biased window of the bedding (50-80% of the
 * short side), slight rotation, colour and light shift, JPEG loss.
 */
async function customerPhoto(source: Buffer, rng: () => number): Promise<Buffer> {
  const upright = await sharp(source, { failOn: 'none' }).rotate().toBuffer()
  const meta = await sharp(upright).metadata()
  const width = meta.width ?? 1
  const height = meta.height ?? 1
  const side = Math.max(32, Math.round(Math.min(width, height) * (0.5 + rng() * 0.3)))
  const left = Math.floor((width - side) * (0.2 + rng() * 0.6))
  const top = Math.floor((height - side) * (0.2 + rng() * 0.6))
  const tint = (rng() - 0.5) * 0.12
  const angle = Math.round((rng() * 16 - 8) * 10) / 10
  return sharp(upright)
    .extract({ left, top, width: side, height: side })
    .rotate(angle, { background: '#ffffff' })
    .recomb([
      [1 + tint, 0, 0],
      [0, 1, 0],
      [0, 0, 1 - tint],
    ])
    .modulate({ brightness: 0.85 + rng() * 0.3 })
    .resize(900, 900, { fit: 'inside' })
    .jpeg({ quality: 55 + Math.floor(rng() * 16) })
    .toBuffer()
}

interface Group {
  key: string
  name: string
  design: string
  type: ProductType
  images: string[]
}

function groupsOf(items: CatalogueItem[]): Group[] {
  const map = new Map<string, Group>()
  for (const item of items) {
    const key = groupKeyOf(item)
    const group = map.get(key) ?? { key, name: item.name, design: item.design.toLowerCase(), type: item.type, images: [] }
    for (const url of imageUrlsOf(item)) if (!group.images.includes(url)) group.images.push(url)
    map.set(key, group)
  }
  return [...map.values()]
    .filter((g) => g.images.length > 0)
    .sort((a, b) => a.key.localeCompare(b.key))
}

function pickOne<T>(list: T[], rng: () => number): T {
  return list[Math.floor(rng() * list.length)]
}

/** Download with retries; a network blip should not drop the product from the run. */
async function fetchWithRetry(url: string, storeUrl: string): Promise<Buffer | null> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const bytes = await fetchCatalogueImage(url, storeUrl, 30_000)
      if (bytes) return bytes
    } catch {
      // retried below
    }
    await sleep(2_000 * attempt)
  }
  return null
}

/**
 * Size charts and spec tables are gallery images too, but they hold no fabric.
 * Flag them when most of the picture is plain light grey or white.
 */
async function isSizeChart(bytes: Buffer): Promise<boolean> {
  const { data, info } = await sharp(bytes, { failOn: 'none' })
    .rotate()
    .resize(96, 96, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  let plain = 0
  for (let i = 0; i + 2 < data.length; i += 3) {
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    if (min > 200 && max - min < 18) plain++
  }
  return plain / (info.width * info.height) > 0.6
}

/** A fabric photo of the group: up to four random gallery images, charts skipped. */
async function loadSource(
  group: Group,
  storeUrl: string,
  rng: () => number,
): Promise<{ url: string; bytes: Buffer } | null> {
  const pool = [...group.images]
  for (let tries = 0; tries < 4 && pool.length > 0; tries++) {
    const url = pool.splice(Math.floor(rng() * pool.length), 1)[0]
    const bytes = await fetchWithRetry(url, storeUrl)
    if (!bytes) continue
    if (await isSizeChart(bytes)) continue
    return { url, bytes }
  }
  return null
}

/** Stratified sample: equal shares of each product type, without repeats. */
function sampleCases(groups: Group[], count: number, rng: () => number): Group[] {
  const types: ProductType[] = ['quilt_cover', 'sheet_set', 'comforter']
  const per = Math.ceil(count / types.length)
  const chosen: Group[] = []
  for (const type of types) {
    const pool = groups.filter((g) => g.type === type && !chosen.includes(g))
    for (let i = 0; i < per && pool.length > 0 && chosen.length < count; i++) {
      const idx = Math.floor(rng() * pool.length)
      chosen.push(pool.splice(idx, 1)[0])
    }
  }
  return chosen.slice(0, count)
}

interface CaseRecord {
  group: string
  type: ProductType
  sourceImage: string
  excludedImage: boolean
  source: PhotoMatch['source']
  picks: number[] | null
  description: string | null
  matchTop1: string | null
  shown: string[]
  top1: boolean
  top3: boolean
  captionTop1: boolean
  captionTop3: boolean
  inShortlist: boolean
  missKind: 'shortlist_miss' | 'pick_miss' | 'selection_miss' | null
  rankInVisual: number
  timingsMs: Record<string, number>
}

interface SweepRecord {
  group: string
  type: ProductType
  rank: number
  top1: boolean
  top9: boolean
  top12: boolean
  excludedImage: boolean
}

const report: {
  run: string
  model: string
  seed: number
  catalogue: { products: number; groups: number; indexedImages: number }
  sweep?: { groups: number; skipped: number; top1: number; top9: number; top12: number; msPerCrop: number; byType: Record<string, { n: number; top1: number; top9: number; top12: number }>; misses: SweepRecord[] }
  pipeline?: {
    cases: number
    skipped: number
    top1: number
    top3: number
    captionTop1: number
    captionTop3: number
    shortlistMisses: number
    pickMisses: number
    selectionMisses: number
    matched: number
    picksMade: number
    byType: Record<string, { n: number; top1: number; top3: number }>
    records: CaseRecord[]
  }
  damask?: {
    shownFirst: string | null
    matchFirst: string | null
    source: PhotoMatch['source']
    picks: number[] | null
    shown: string[]
    replyText: string | null
    replyHasPermalink: boolean
    timingsMs: Record<string, number>
  }
  targets: { top12: number; top1: number; top3: number }
  variants?: { name: string; top1: number; top12: number; design12: number }[]
  margins?: { threshold: number; coverage: number; precision: number }[]
  designMargins?: { threshold: number; coverage: number; precision: number }[]
  similarityFloors?: { threshold: number; coverage: number; precision: number }[]
  passed?: Record<string, boolean>
} = {
  run: RUN_ID,
  model: '',
  seed: SEED,
  catalogue: { products: 0, groups: 0, indexedImages: 0 },
  targets: { top12: TARGET_TOP12, top1: TARGET_TOP1, top3: TARGET_TOP3 },
}

describe.skipIf(!enabled)('photo matching, live evaluation', () => {
  let accountId: string
  let config: AiConfig
  let snapshot: CatalogueSnapshot
  let storeUrl: string
  let embedder: Embedder
  let groups: Group[] = []
  const rng = mulberry32(SEED)

  beforeAll(async () => {
    const rows = (await sql()`
      SELECT account_id FROM woocommerce_configs WHERE is_active = true LIMIT 1
    `) as { account_id: string }[]
    const row = rows[0]
    if (!row) throw new Error('no active WooCommerce store configured')
    accountId = row.account_id
    const db = supabaseAdmin()
    const aiConfig = await loadAiConfig(db, row.account_id, { requireActive: false })
    if (!aiConfig) throw new Error('no AI config for the account')
    // Optional per-run key override (never written to disk): lets the eval use
    // a different provider key without changing the account's stored config.
    const keyOverride = process.env.PHOTO_EVAL_API_KEY?.trim()
    config = keyOverride ? { ...aiConfig, apiKey: keyOverride } : aiConfig

    // The store can be slow to answer; retry the catalogue load a few times.
    let loaded = await loadAccountCatalogue(db, row.account_id)
    for (let attempt = 2; !loaded.snapshot && attempt <= 3; attempt++) {
      await sleep(10_000)
      loaded = await loadAccountCatalogue(db, row.account_id)
    }
    if (!loaded.snapshot) throw new Error('catalogue did not load')
    snapshot = loaded.snapshot
    storeUrl = snapshot.storeUrl
    groups = groupsOf(snapshot.items)

    embedder = await getDefaultEmbedder()
    report.model = embedder.model
    report.catalogue = { products: snapshot.items.length, groups: groups.length, indexedImages: 0 }

    const allImages = [...new Set(snapshot.items.flatMap(imageUrlsOf))]
    let fetched = 0
    const started = Date.now()
    const stats = await ensureVisualIndex({
      storeUrl,
      items: snapshot.items,
      store: postgresVectorStore(),
      embedder,
      fetchImage: async (url) => {
        const bytes = await fetchCatalogueImage(url, storeUrl)
        fetched++
        if (fetched % 100 === 0) {
          console.log(`[eval] index ${fetched}/${allImages.length} images, ${Math.round((Date.now() - started) / 1000)}s`)
        }
        return bytes
      },
      concurrency: 3,
    })
    report.catalogue.indexedImages = visualIndexRows(storeUrl, embedder.model).size
    console.log(`[eval] index ready: ${JSON.stringify(stats)} in ${Math.round((Date.now() - started) / 1000)}s`)
  }, 60 * 60 * 1000)

  it.skipIf(!SWEEP)('sweep: every design + colour, customer-style close-up, whole catalogue (no AI calls)', async () => {
    const rows = visualIndexRows(storeUrl, embedder.model)
    const records: SweepRecord[] = []
    const byType: Record<string, { n: number; top1: number; top9: number; top12: number }> = {}

    // Every variant scores the same photos, so the comparison is fair.
    const tallies = VARIANTS.map(() => ({ top1: 0, top9: 0, top12: 0, design12: 0 }))
    const marginRecords: { margin: number; correct: boolean }[] = []
    const designMarginRecords: { margin: number; correct: boolean }[] = []
    const similarityRecords: { margin: number; correct: boolean }[] = []
    let skipped = 0
    let totalEmbedMs = 0
    let totalCropsEmbedded = 0
    for (const group of groups) {
      const src = await loadSource(group, storeUrl, rng)
      if (!src) {
        skipped++
        continue
      }
      const exclude = group.images.length > 1 ? new Set([src.url]) : new Set<string>()
      const photo = await customerPhoto(src.bytes, rng)
      const allCrops = await cropImage(photo, INDEX_CROPS)
      const tEmbed = Date.now()
      const fullQuery = await photoQueryFrom(allCrops, embedder)
      totalEmbedMs += Date.now() - tEmbed
      totalCropsEmbedded += allCrops.length
      let defaultRank = -1
      for (let v = 0; v < VARIANTS.length; v++) {
        const variant = VARIANTS[v]
        const query = {
          crops: fullQuery.crops.filter((q) => variant.queryCrops.some((c) => c.name === q.crop)),
        }
        const ranked = rankByImage(rows, snapshot.items, query, {
          excludeImageUrls: exclude,
          colorWeight: variant.colorWeight,
        })
        const rank = ranked.findIndex((r) => r.key === group.key)
        if (v === 0 && ranked.length > 1) {
          marginRecords.push({ margin: ranked[0].score - ranked[1].score, correct: rank === 0 })
          // Same margin at design level: best colourway of each design, in order.
          const designs: typeof ranked = []
          const seenDesigns = new Set<string>()
          for (const r of ranked) {
            const d = r.item.design.toLowerCase()
            if (seenDesigns.has(d)) continue
            seenDesigns.add(d)
            designs.push(r)
          }
          if (designs.length > 1) {
            designMarginRecords.push({
              margin: designs[0].score - designs[1].score,
              correct: designs[0].item.design.toLowerCase() === group.design,
            })
          }
          // Absolute similarity of the best candidate (the score with no colour term).
          similarityRecords.push({
            margin: ranked[0].similarity,
            correct: ranked[0].item.design.toLowerCase() === group.design,
          })
        }
        if (rank === 0) tallies[v].top1++
        if (rank >= 0 && rank < 9) tallies[v].top9++
        if (rank >= 0 && rank < 12) tallies[v].top12++
        // Colourways of one design look alike; the shortlist only has to hold the design.
        if (ranked.slice(0, 12).some((r) => r.item.design.toLowerCase() === group.design)) tallies[v].design12++
        if (v === 0) defaultRank = rank
      }
      const rank = defaultRank
      const record: SweepRecord = {
        group: group.name,
        type: group.type,
        rank,
        top1: rank === 0,
        top9: rank >= 0 && rank < 9,
        top12: rank >= 0 && rank < 12,
        excludedImage: exclude.size > 0,
      }
      records.push(record)
      const bucket = (byType[group.type] ??= { n: 0, top1: 0, top9: 0, top12: 0 })
      bucket.n++
      if (record.top1) bucket.top1++
      if (record.top9) bucket.top9++
      if (record.top12) bucket.top12++
    }

    // Calibrate the similarity-fallback margin: how often is the leader right when it leads by at least t?
    const calibrate = (records: { margin: number; correct: boolean }[], steps = [0.0005, 0.001, 0.002, 0.003, 0.005, 0.01, 0.02]) =>
      steps.map((t) => {
        const covered = records.filter((m) => m.margin >= t)
        return {
          threshold: t,
          coverage: records.length ? covered.length / records.length : 0,
          precision: covered.length ? covered.filter((m) => m.correct).length / covered.length : 0,
        }
      })
    report.margins = calibrate(marginRecords)
    report.designMargins = calibrate(designMarginRecords)
    report.similarityFloors = calibrate(similarityRecords, [0.8, 0.82, 0.84, 0.86, 0.88, 0.9, 0.92, 0.94])

    report.variants = VARIANTS.map((variant, v) => ({
      name: variant.name,
      top1: records.length ? tallies[v].top1 / records.length : 0,
      top12: records.length ? tallies[v].top12 / records.length : 0,
      design12: records.length ? tallies[v].design12 / records.length : 0,
    }))

    const n = records.length
    const top1 = records.filter((r) => r.top1).length
    const top9 = records.filter((r) => r.top9).length
    const top12 = records.filter((r) => r.top12).length
    const msPerCrop = totalCropsEmbedded ? Math.round(totalEmbedMs / totalCropsEmbedded) : 0
    report.sweep = {
      groups: n,
      skipped,
      top1: n ? top1 / n : 0,
      top9: n ? top9 / n : 0,
      top12: n ? top12 / n : 0,
      msPerCrop,
      byType: Object.fromEntries(
        Object.entries(byType).map(([k, v]) => [k, { ...v, top1: v.top1 / v.n, top9: v.top9 / v.n, top12: v.top12 / v.n }]),
      ),
      misses: records.filter((r) => !r.top9),
    }
    console.log(
      `[eval] sweep (${embedder.model}): ${n} groups, top1 ${(100 * top1 / n).toFixed(1)}%, top9 ${(100 * top9 / n).toFixed(1)}%, top12 ${(100 * top12 / n).toFixed(1)}%, ${msPerCrop}ms/crop (6 crops = ${msPerCrop * 6}ms)`,
    )
    expect(n).toBeGreaterThan(0)
  }, 60 * 60 * 1000)

  it(`pipeline: ${CASES} random products through matchCataloguePhoto and the selector`, async () => {
    // Oversample: products with no usable fabric photo are skipped, not counted.
    const sample = sampleCases(groups, CASES + 12, rng)
    const records: CaseRecord[] = []
    const byType: Record<string, { n: number; top1: number; top3: number }> = {}
    const caseDir = path.join(OUT_DIR, RUN_ID)
    mkdirSync(caseDir, { recursive: true })
    let skipped = 0

    for (let i = 0; i < sample.length && records.length < CASES; i++) {
      const group = sample[i]
      const src = await loadSource(group, storeUrl, rng)
      if (!src) {
        skipped++
        continue
      }
      const source = src.url
      const exclude = group.images.length > 1 ? new Set([source]) : new Set<string>()
      const photo = await customerPhoto(src.bytes, rng)
      const label = `case-${String(records.length + 1).padStart(2, '0')}`
      writeFileSync(path.join(caseDir, `${label}-photo.jpg`), photo)

      // Pace between real calls so Groq stays under its tokens-per-minute cap.
      if (records.length > 0) await sleep(PACE_MS)
      const result = await matchWithRetry(
        () =>
          matchCataloguePhoto({
            config,
            snapshot,
            mediaUrl: null,
            mimeType: 'image/jpeg',
            metaMediaId: null,
            accessToken: null,
            describeTimeoutMs: DESCRIBE_TIMEOUT_MS,
            deps: {
              embedder,
              store: postgresVectorStore(),
              loadMedia: async () => ({ buffer: photo, mimeType: 'image/jpeg' }),
              excludeImageUrls: exclude,
            },
          }),
        label,
      )

      // What the customer would see: the same turn text enrichment writes, then the selector.
      const turnText = result.description
        ? photoTurnText(result.description)
        : 'Customer sent a product photo.'
      const line = formatMatchLine(result.matches.map((m) => m.name))
      const turn = line ? `${turnText}\n${line}` : turnText
      const plan = planConversation([turn], { designs: snapshot.designs })
      const shownItems = selectFromCatalogue(snapshot.items, plan, { customerTurns: [turn] }).items.slice(0, 3)
      const shown = shownItems.map((item) => groupKeyOf(item))

      // Score a second time with the real "bedspreads" caption, at no extra AI cost.
      const captionTurn =
        `Customer sent a product photo. Caption: Do you sell bedspreads in this pattern and colour?` +
        (result.description ? `\n\n${turnText.replace(/^Customer sent a product photo\.\s*/, '')}` : '') +
        (line ? `\n${line}` : '')
      const captionPlan = planConversation([captionTurn], { designs: snapshot.designs })
      const captionShown = selectFromCatalogue(snapshot.items, captionPlan, { customerTurns: [captionTurn] })
        .items.slice(0, 3)
        .map((item) => groupKeyOf(item))

      const top1 = shown[0] === group.key
      const top3 = shown.includes(group.key)
      const captionTop1 = captionShown[0] === group.key
      const captionTop3 = captionShown.includes(group.key)
      const inShortlist = result.shortlist.some((s) => s.key === group.key)
      const inMatches = result.matches.some((m) => groupKeyOf(m) === group.key)
      const missKind: CaseRecord['missKind'] = top1
        ? null
        : !inShortlist
          ? 'shortlist_miss'
          : !inMatches
            ? 'pick_miss'
            : 'selection_miss'
      const rankInVisual = result.visual.findIndex((v) => v.key === group.key)
      records.push({
        group: group.name,
        type: group.type,
        sourceImage: source,
        excludedImage: exclude.size > 0,
        source: result.source,
        picks: result.picks,
        description: result.description,
        matchTop1: result.matches[0]?.name ?? null,
        shown: shownItems.map((item) => item.name),
        top1,
        top3,
        captionTop1,
        captionTop3,
        inShortlist,
        missKind,
        rankInVisual,
        timingsMs: result.timingsMs,
      })
      const bucket = (byType[group.type] ??= { n: 0, top1: 0, top3: 0 })
      bucket.n++
      if (top1) bucket.top1++
      if (top3) bucket.top3++

      if (!top1) {
        writeFileSync(path.join(caseDir, `${label}-MISS-photo.jpg`), photo)
        if (result.sheetJpeg) writeFileSync(path.join(caseDir, `${label}-MISS-sheet.jpg`), result.sheetJpeg)
      }
      console.log(
        `[eval] ${label} ${top1 ? 'top1' : top3 ? 'top3' : 'MISS'}${missKind ? `(${missKind})` : ''} cap=${captionTop1 ? 'top1' : captionTop3 ? 'top3' : 'MISS'} ${group.name} | source=${result.source} picks=${JSON.stringify(result.picks)} | shown: ${shownItems.map((s) => s.name).join(' ; ') || '(none)'}`,
      )
    }

    const n = records.length
    const top1 = records.filter((r) => r.top1).length
    const top3 = records.filter((r) => r.top3).length
    const captionTop1 = records.filter((r) => r.captionTop1).length
    const captionTop3 = records.filter((r) => r.captionTop3).length
    report.pipeline = {
      cases: n,
      skipped,
      top1: n ? top1 / n : 0,
      top3: n ? top3 / n : 0,
      captionTop1: n ? captionTop1 / n : 0,
      captionTop3: n ? captionTop3 / n : 0,
      shortlistMisses: records.filter((r) => r.missKind === 'shortlist_miss').length,
      pickMisses: records.filter((r) => r.missKind === 'pick_miss').length,
      selectionMisses: records.filter((r) => r.missKind === 'selection_miss').length,
      matched: records.filter((r) => r.source !== 'none').length,
      picksMade: records.filter((r) => r.picks !== null).length,
      byType: Object.fromEntries(
        Object.entries(byType).map(([k, v]) => [k, { n: v.n, top1: v.top1 / v.n, top3: v.top3 / v.n }]),
      ),
      records,
    }
    console.log(
      `[eval] pipeline: ${n} cases, top1 ${(100 * top1 / n).toFixed(1)}%, top3 ${(100 * top3 / n).toFixed(1)}%, captionTop1 ${(100 * captionTop1 / n).toFixed(1)}%, captionTop3 ${(100 * captionTop3 / n).toFixed(1)}% (shortlistMiss=${report.pipeline.shortlistMisses}, pickMiss=${report.pipeline.pickMisses}, selectionMiss=${report.pipeline.selectionMisses})`,
    )
    expect(n).toBeGreaterThan(0)
  }, 2 * 60 * 60 * 1000)

  it('the real damask photo: Heritage Motif Sage Green comes first', async () => {
    // Let the provider's token window recover after the last pipeline case.
    await sleep(PACE_MS)
    const photo = readFileSync(DAMASK_FIXTURE)
    const result = await matchWithRetry(
      () =>
        matchCataloguePhoto({
          config,
          snapshot,
          mediaUrl: null,
          mimeType: 'image/jpeg',
          metaMediaId: null,
          accessToken: null,
          describeTimeoutMs: DESCRIBE_TIMEOUT_MS,
          deps: {
            embedder,
            store: postgresVectorStore(),
            loadMedia: async () => ({ buffer: photo, mimeType: 'image/jpeg' }),
          },
        }),
      'damask',
    )
    const photoLine = result.description
      ? photoTurnText(result.description).replace(/^Customer sent a product photo\.\s*/, '')
      : null
    const line = formatMatchLine(result.matches.map((m) => m.name))
    const turn =
      `Customer sent a product photo. Caption: Do sell bedspreads in this pattern and color?` +
      (photoLine ? `\n\n${photoLine}` : '') +
      (line ? `\n${line}` : '')
    const plan = planConversation([turn], { designs: snapshot.designs })
    const shownItems = selectFromCatalogue(snapshot.items, plan, { customerTurns: [turn] }).items
    const shownFirst = shownItems[0]?.name ?? null

    // Verify the actual WhatsApp reply text includes the Heritage Motif Sage Green permalink.
    const composed = await composeGroundedReply({
      db: supabaseAdmin(),
      accountId,
      config,
      messages: [{ role: 'user', content: turn }],
      mode: 'auto_reply',
    })
    const replyText = composed.text
    const replyHasPermalink = /heritage-motif-7-piece-set-sage-green/i.test(replyText)

    report.damask = {
      shownFirst,
      matchFirst: result.matches[0]?.name ?? null,
      source: result.source,
      picks: result.picks,
      shown: shownItems.slice(0, 3).map((i) => i.name),
      replyText,
      replyHasPermalink,
      timingsMs: result.timingsMs,
    }
    console.log(`[eval] damask: first shown = ${shownFirst} (source=${result.source}, replyHasPermalink=${replyHasPermalink})`)
    expect(shownFirst).toMatch(/Heritage Motif/i)
    expect(shownFirst).toMatch(/Sage Green/i)
    expect(replyHasPermalink).toBe(true)
  }, 2 * 60 * 60 * 1000)

  afterAll(() => {
    const model = visualModelId()
    const sweep = report.sweep
    const pipeline = report.pipeline
    const passed = {
      sweepTop12: sweep ? sweep.top12 >= TARGET_TOP12 : false,
      pipelineTop1: pipeline ? pipeline.top1 >= TARGET_TOP1 : false,
      pipelineTop3: pipeline ? pipeline.top3 >= TARGET_TOP3 : false,
      damaskFirst: report.damask ? /Heritage Motif.*Sage Green/i.test(report.damask.shownFirst ?? '') : false,
    }
    report.passed = passed
    mkdirSync(OUT_DIR, { recursive: true })
    writeFileSync(path.join(OUT_DIR, `photo-match-${RUN_ID}.json`), JSON.stringify({ ...report, modelId: model }, null, 2))
    writeFileSync(path.join(OUT_DIR, `photo-match-${RUN_ID}.md`), markdown(report, passed))
    console.log(`[eval] report: data/eval/photo-match-${RUN_ID}.md`)
  })
})

function pct(x: number): string {
  return `${(100 * x).toFixed(1)}%`
}

function markdown(r: typeof report, passed: Record<string, boolean>): string {
  const lines: string[] = []
  lines.push(`# Photo matching eval: ${r.run}`, '')
  lines.push(`- Model: \`${r.model}\``, `- Seed: ${r.seed}`, `- Catalogue: ${r.catalogue.products} products, ${r.catalogue.groups} design + colour groups, ${r.catalogue.indexedImages} indexed images`, '')
  lines.push('| Check | Result | Target | Pass |', '| --- | --- | --- | --- |')
  if (r.sweep) {
    lines.push(`| Sweep top 9 (contact sheet slots, ${r.sweep.groups} groups) | ${pct(r.sweep.top9)} | — | ${r.sweep.msPerCrop} ms/crop |`)
    lines.push(`| Sweep top 12 (all ${r.sweep.groups} groups) | ${pct(r.sweep.top12)} | ${pct(r.targets.top12)} | ${passed.sweepTop12 ? 'yes' : 'no'} |`)
  }
  if (r.pipeline) {
    lines.push(`| Pipeline top 1 (${r.pipeline.cases} cases) | ${pct(r.pipeline.top1)} | ${pct(r.targets.top1)} | ${passed.pipelineTop1 ? 'yes' : 'no'} |`)
    lines.push(`| Pipeline top 3 | ${pct(r.pipeline.top3)} | ${pct(r.targets.top3)} | ${passed.pipelineTop3 ? 'yes' : 'no'} |`)
    lines.push(`| Pipeline top 1 (with bedspreads caption) | ${pct(r.pipeline.captionTop1)} | ${pct(r.targets.top1)} | ${r.pipeline.captionTop1 >= r.targets.top1 ? 'yes' : 'no'} |`)
    lines.push(`| Pipeline top 3 (with bedspreads caption) | ${pct(r.pipeline.captionTop3)} | ${pct(r.targets.top3)} | ${r.pipeline.captionTop3 >= r.targets.top3 ? 'yes' : 'no'} |`)
  }
  if (r.damask) {
    lines.push(`| Real damask photo, Sage Green first | ${r.damask.shownFirst ?? 'none'} | Heritage Motif Sage Green | ${passed.damaskFirst ? 'yes' : 'no'} |`)
    lines.push(`| Real damask WhatsApp reply has Sage Green link | ${r.damask.replyHasPermalink ? 'yes' : 'no'} | yes | ${r.damask.replyHasPermalink ? 'yes' : 'no'} |`)
  }
  lines.push('')
  if (r.variants) {
    lines.push('## Scoring variants (same photos)', '', '| Variant | Top 1 (exact colourway) | Top 12 (exact colourway) | Design in top 12 |', '| --- | --- | --- | --- |')
    for (const v of r.variants) lines.push(`| ${v.name} | ${pct(v.top1)} | ${pct(v.top12)} | ${pct(v.design12)} |`)
    lines.push('')
  }
  if (r.margins) {
    lines.push('## Similarity margin calibration (shipped default)', '', '| Lead of top colourway at least | Coverage | Top colourway is right |', '| --- | --- | --- |')
    for (const m of r.margins) lines.push(`| ${m.threshold.toFixed(4)} | ${pct(m.coverage)} | ${pct(m.precision)} |`)
    lines.push('')
    if (r.similarityFloors) {
      lines.push('## Absolute similarity floor (top candidate, no colour term)', '', '| Cosine at least | Coverage | Top design is right |', '| --- | --- | --- |')
      for (const m of r.similarityFloors) lines.push(`| ${m.threshold.toFixed(2)} | ${pct(m.coverage)} | ${pct(m.precision)} |`)
      lines.push('')
    }
    if (r.designMargins) {
      lines.push('## Design margin calibration (shipped default)', '', '| Lead of top design at least | Coverage | Top design is right |', '| --- | --- | --- |')
      for (const m of r.designMargins) lines.push(`| ${m.threshold.toFixed(4)} | ${pct(m.coverage)} | ${pct(m.precision)} |`)
      lines.push('')
    }
  }
  if (r.sweep) {
    lines.push('## Sweep by type', '', '| Type | Groups | Top 1 | Top 9 | Top 12 |', '| --- | --- | --- | --- | --- |')
    for (const [type, v] of Object.entries(r.sweep.byType)) lines.push(`| ${type} | ${v.n} | ${pct(v.top1)} | ${pct(v.top9)} | ${pct(v.top12)} |`)
    lines.push('')
    if (r.sweep.misses.length) {
      lines.push('### Sweep misses (outside top 9)', '')
      for (const m of r.sweep.misses) lines.push(`- ${m.group} (${m.type}), rank ${m.rank < 0 ? 'not found' : m.rank + 1}`)
      lines.push('')
    }
  }
  if (r.pipeline) {
    lines.push('## Pipeline by type', '', '| Type | Cases | Top 1 | Top 3 |', '| --- | --- | --- | --- |')
    for (const [type, v] of Object.entries(r.pipeline.byType)) lines.push(`| ${type} | ${v.n} | ${pct(v.top1)} | ${pct(v.top3)} |`)
    lines.push(
      '',
      `Matched by vision pick: ${r.pipeline.matched}/${r.pipeline.cases}. Picks made: ${r.pipeline.picksMade}/${r.pipeline.cases}. Misses: ${r.pipeline.shortlistMisses} shortlist, ${r.pipeline.pickMisses} pick, ${r.pipeline.selectionMisses} selection. Products skipped: ${r.pipeline.skipped}.`,
      '',
    )
    lines.push('## Cases', '', '| # | Source product | Source | Picks | Shown first | Top 1 | Caption Top 1 | Miss kind |', '| --- | --- | --- | --- | --- | --- | --- | --- |')
    r.pipeline.records.forEach((c, i) => {
      lines.push(`| ${i + 1} | ${c.group} | ${c.source} | ${JSON.stringify(c.picks)} | ${c.shown[0] ?? '(none)'} | ${c.top1 ? 'yes' : 'no'} | ${c.captionTop1 ? 'yes' : 'no'} | ${c.missKind ?? '—'} |`)
    })
    lines.push('')
  }
  if (r.damask) {
    lines.push('## Damask photo', '', `- Source: ${r.damask.source}, picks ${JSON.stringify(r.damask.picks)}`, `- Reply has Sage Green link: ${r.damask.replyHasPermalink ? 'yes' : 'no'}`, `- Shown, in order:`)
    for (const s of r.damask.shown) lines.push(`  1. ${s}`)
    if (r.damask.replyText) {
      lines.push('', '### Composed WhatsApp reply', '', r.damask.replyText, '')
    }
    lines.push('')
  }
  return lines.join('\n')
}
