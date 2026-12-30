import type { SupabaseClient } from '@/lib/db/supabase-types'
import { decrypt } from '@/lib/whatsapp/encryption'
import {
  loadCatalogue,
  normalizePermalink,
  type CatalogueItem,
  type CatalogueSnapshot,
  type ProductType,
} from './catalogue'
import { COLOR_FAMILY_LABEL, NEAR_COLOR_FAMILIES } from './colors'
import { patternFamiliesOf } from './patterns'
import {
  planConversation,
  type PlannedOrder,
  type PlannedQuery,
  type PlannedRelation,
} from './query-planner'
import { CHEAPEST_PICK, PRICIEST_PICK, detailTopicOf, quantitiesBySize, quantityOf, type DetailTopic, type MaterialWish } from './shopper-language'

const MAX_EXCERPTS = 5
const MAX_COLOR_NAMES = 12

export type MatchLevel = 'exact' | 'partial' | 'none'

export interface CatalogueSelection {
  items: CatalogueItem[]
  /** Short statements computed from the whole catalogue for the prompt. */
  facts: string[]
  /** exact = every filter met; partial = budget / piece count relaxed;
   *  none = requested size, type, design or colour is not stocked. */
  match: MatchLevel
  /** First line for a deterministic product-list reply. */
  headline: string
  /**
   * Catalogue ids of the closest visual matches on a customer-photo turn
   * (tier 0). Finalize sends only these as photos when set.
   */
  photoMatchIds?: number[]
  /** Set when every matching product is sold out; the reply must say so. */
  soldOutNote?: string
  /** The rows are products the customer is already looking at. */
  focused?: boolean
  /** A direct answer from the catalogue, used when the model cannot give one. */
  answer?: string
  /** Customer-facing sentence saying what is missing, kept above photos. */
  notice?: string
}

export interface SelectOptions {
  /** Permalinks already sent in the latest assistant message. */
  citedPermalinks?: string[]
  /** Recent customer turns, used to rank a product-photo match. */
  customerTurns?: string[]
  /** Product links in the last bot reply; the anchor when a relation turn has no quote. */
  anchorUrls?: string[]
  /** Product links already shared earlier in this conversation (browse rotation). */
  shownUrls?: string[]
  /** The bot reply before each of `customerTurns`, aligned with the plan's trail. */
  repliesBefore?: string[]
  /** The customer asked to be told when a sold-out product is back. */
  notify?: boolean
}

export interface ProductRetrieval extends CatalogueSelection {
  /** Account has an active WooCommerce store URL. */
  configured: boolean
  plan: PlannedQuery
  excerpts: string[]
  isKnownPermalink: (url: string) => boolean
  /** What the whole store sells, for grounding and for checking the reply. */
  store?: StoreFacts
}

export interface StoreFacts {
  url: string
  /** One line on what the store sells. */
  summary: string
  /** Every price in the catalogue. */
  prices: number[]
  /** Lowercased design names. */
  designs: string[]
  /** Product kinds the store does not sell ("rajai"). */
  notSold: string[]
}

const SIZE_ORDER = ['single', 'king-single', 'double', 'queen', 'king', 'super-king', 'standard']
const SIZE_LABEL: Record<string, string> = {
  single: 'Single',
  'king-single': 'King Single',
  double: 'Double',
  queen: 'Queen',
  king: 'King',
  'super-king': 'Super King',
  standard: 'Standard',
}
const TYPE_LABEL: Record<ProductType, string> = {
  quilt_cover: 'quilt cover sets',
  sheet_set: 'bedsheet sets',
  comforter: 'comforters',
  other: 'other products',
}
const TYPE_SINGULAR: Record<ProductType, string> = {
  quilt_cover: 'Quilt cover set',
  sheet_set: 'Bedsheet set',
  comforter: 'Comforter',
  other: 'Product',
}

function sizeLabel(slug: string): string {
  return SIZE_LABEL[slug] ?? slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

function joinOr(values: string[]): string {
  if (values.length <= 1) return values[0] ?? ''
  return `${values.slice(0, -1).join(', ')} or ${values[values.length - 1]}`
}

function colorPhrase(colors: string[]): string {
  return joinOr(colors.map((c) => (COLOR_FAMILY_LABEL[c] ?? c).toLowerCase()))
}

function money(n: number): string {
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`
}

/** "Queen quilt cover sets in orange / terracotta tones under $100". */
export function describeScope(
  plan: PlannedQuery,
  parts: { size?: boolean; type?: boolean; color?: boolean; price?: boolean; design?: boolean } = {},
): string {
  const use = { size: true, type: true, color: true, price: true, design: true, ...parts }
  const bits: string[] = []
  // Comforters are one Standard size. A "king comforter" ask must not be
  // described as a King product that is out of stock.
  if (use.size && plan.comforterExplicit) bits.push('Standard')
  else if (use.size && plan.sizeSlugs.length > 0) bits.push(joinOr(plan.sizeSlugs.map(sizeLabel)))
  if (use.design && plan.designs.length > 0) bits.push(joinOr(plan.designs))
  bits.push(
    use.type && plan.types.length > 0
      ? joinOr(plan.types.map((t) => TYPE_LABEL[t]))
      : 'products',
  )
  let out = bits.join(' ')
  if (use.color && plan.colors.length > 0) out += ` in ${colorPhrase(plan.colors)}`
  if (use.price && plan.maxPrice != null) {
    out += plan.minPrice != null ? ` between ${money(plan.minPrice)} and ${money(plan.maxPrice)}` : ` at or under ${money(plan.maxPrice)}`
  }
  return out
}

function inStockFirst(items: CatalogueItem[]): CatalogueItem[] {
  return [...items].sort((a, b) => Number(b.inStock) - Number(a.inStock))
}

/** Distinct colour (then design) first so five rows are not one colourway. */
function diversify(items: CatalogueItem[], limit: number, key = (i: CatalogueItem) => i.colorName ?? i.design): CatalogueItem[] {
  const seen = new Set<string>()
  const first: CatalogueItem[] = []
  const rest: CatalogueItem[] = []
  for (const item of items) {
    const k = key(item).toLowerCase()
    if (!seen.has(k)) {
      seen.add(k)
      first.push(item)
    } else {
      rest.push(item)
    }
  }
  return [...first, ...rest].slice(0, limit)
}

/** At most one row per key — used for "different designs" so colourways of one design do not fill the list. */
function diversifyUnique(
  items: CatalogueItem[],
  limit: number,
  key: (i: CatalogueItem) => string,
): CatalogueItem[] {
  const seen = new Set<string>()
  const out: CatalogueItem[] = []
  for (const item of items) {
    if (out.length >= limit) break
    const k = key(item).toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(item)
  }
  return out
}

function sizesLine(items: CatalogueItem[]): string {
  const counts = new Map<string, number>()
  for (const i of items) if (i.sizeSlug) counts.set(i.sizeSlug, (counts.get(i.sizeSlug) ?? 0) + 1)
  return [...counts.entries()]
    .sort((a, b) => {
      const ia = SIZE_ORDER.indexOf(a[0])
      const ib = SIZE_ORDER.indexOf(b[0])
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
    })
    .map(([slug, n]) => `${sizeLabel(slug)} (${n})`)
    .join(', ')
}

function typesLine(items: CatalogueItem[]): string {
  const counts = new Map<ProductType, number>()
  for (const i of items) counts.set(i.type, (counts.get(i.type) ?? 0) + 1)
  return [...counts.entries()].map(([t, n]) => `${TYPE_LABEL[t]} (${n})`).join(', ')
}

function colorNamesByFamily(items: CatalogueItem[]): string[] {
  const byFamily = new Map<string, string[]>()
  const seen = new Set<string>()
  for (const item of items) {
    if (!item.colorName) continue
    const key = item.colorName.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const family = item.colorFamilies[0] ?? 'other'
    const list = byFamily.get(family) ?? []
    list.push(item.colorName)
    byFamily.set(family, list)
  }
  const order = [...Object.keys(COLOR_FAMILY_LABEL), 'other']
  return order
    .filter((f) => byFamily.has(f))
    .map((f) => `- ${COLOR_FAMILY_LABEL[f] ?? 'Other'}: ${byFamily.get(f)!.join(', ')}`)
}

function distinctColorNames(items: CatalogueItem[], limit: number): string[] {
  const out: string[] = []
  for (const item of items) {
    if (item.colorName && !out.includes(item.colorName)) out.push(item.colorName)
    if (out.length >= limit) break
  }
  return out
}

const PHOTO_TURN_RE = /Customer sent a product photo|\[Photo looks like:/i
const RANK_STOP = new Set([
  'a', 'an', 'the', 'this', 'that', 'with', 'and', 'or', 'of', 'in', 'on', 'for', 'to',
  'is', 'are', 'be', 'it', 'can', 'get', 'me', 'you', 'we', 'do', 'have', 'shown',
  'styled', 'featuring', 'from', 'into', 'your', 'our', 'my', 'like', 'looks',
])

function rankTokens(text: string): Set<string> {
  const out = new Set<string>()
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || RANK_STOP.has(raw)) continue
    if (raw.length < 2 && !/\d/.test(raw)) continue
    const stem = raw.length > 4 && raw.endsWith('s') && !raw.endsWith('ss') ? raw.slice(0, -1) : raw
    if (RANK_STOP.has(stem)) continue
    out.add(stem)
  }
  return out
}

/** Latest product-photo turn only, so older photos in the thread never pollute ranking. */
function photoQueryText(turns: string[] | undefined): string | null {
  const list = turns ?? []
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i]?.trim()
    if (t && PHOTO_TURN_RE.test(t)) return t
  }
  return null
}

/** How many photo words show up in the name, colour, or short description. */
function photoOverlap(item: CatalogueItem, query: Set<string>): number {
  const hay = rankTokens([item.name, item.colorName, item.blurb].filter(Boolean).join(' '))
  let score = 0
  for (const token of query) if (hay.has(token)) score++
  return score
}

/** A maroon ground is sold as Terracotta in this catalogue. */
const GROUND_COLOR_ALIASES: Record<string, string[]> = {
  maroon: ['terracotta'],
  burgundy: ['terracotta'],
  wine: ['terracotta'],
  crimson: ['terracotta'],
}

function rankPhotoMatches(items: CatalogueItem[], photoText: string): CatalogueItem[] {
  const query = rankTokens(photoText)
  for (const [word, extra] of Object.entries(GROUND_COLOR_ALIASES)) {
    if (query.has(word)) for (const token of extra) query.add(token)
  }
  return [...items].sort(
    (a, b) =>
      Number(b.inStock) - Number(a.inStock) || photoOverlap(b, query) - photoOverlap(a, query),
  )
}

function itemPatterns(item: CatalogueItem): string[] {
  if (item.patterns && item.patterns.length > 0) return item.patterns
  return patternFamiliesOf([item.name, item.design, item.blurb].filter(Boolean).join(' '))
}

function designColorKey(item: CatalogueItem): string {
  return `${item.design.toLowerCase()}::${(item.colorName ?? '').toLowerCase()}`
}

function dedupeDesignColor(items: CatalogueItem[]): CatalogueItem[] {
  const seen = new Set<string>()
  const out: CatalogueItem[] = []
  for (const item of items) {
    const key = designColorKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

function summarizeGroup(rep: CatalogueItem, all: CatalogueItem[]): string {
  const key = designColorKey(rep)
  const variants = all.filter((i) => designColorKey(i) === key)
  const sizeBits: string[] = []
  const seenSizes = new Set<string>()
  for (const v of variants) {
    const label = v.size ? `${v.size} ${v.priceLabel}` : v.priceLabel
    if (!seenSizes.has(label)) {
      seenSizes.add(label)
      sizeBits.push(label)
    }
  }
  return `${rep.name} — ${sizeBits.join(', ')}`
}

function normalizeMatchName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\u2010-\u2015-]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * A typed "quilt cover" ask means a quilt cover set. A 7-piece bedsheet set
 * that happens to include a quilt cover is a different product. Photo matches
 * and an explicit 5-piece-or-larger ask may still use those sets.
 */
function allowsQuiltInsideSheetSet(plan: Pick<PlannedQuery, 'photo' | 'pieces'>): boolean {
  return plan.photo != null || (plan.pieces != null && plan.pieces >= 5)
}

function matchesRequestedTypes(item: CatalogueItem, plan: Pick<PlannedQuery, 'types' | 'photo' | 'pieces'>): boolean {
  if (plan.types.length === 0) return true
  if (plan.types.includes(item.type as never)) return true
  return allowsQuiltInsideSheetSet(plan) && plan.types.includes('quilt_cover') && Boolean(item.includesQuiltCover)
}

function selectPhotoTiers(
  pool: CatalogueItem[],
  plan: PlannedQuery,
  photoText: string | null,
  priorFacts: string[],
  baseMatch: MatchLevel,
  visualPool: CatalogueItem[] = pool,
  allItems: CatalogueItem[] = visualPool,
): CatalogueSelection {
  const photo = plan.photo!
  const wantedColors = new Set(photo.colors)
  const wantedPatterns = new Set(photo.patterns)
  const nearColors = new Set<string>()
  for (const c of photo.colors) {
    for (const near of NEAR_COLOR_FAMILIES[c] ?? []) {
      if (!wantedColors.has(near)) nearColors.add(near)
    }
  }

  const ranked = photoText ? rankPhotoMatches(pool, photoText) : inStockFirst(pool)
  const hasColor = (i: CatalogueItem) =>
    wantedColors.size > 0 && i.colorFamilies.some((f) => wantedColors.has(f))
  const hasNearColor = (i: CatalogueItem) =>
    nearColors.size > 0 && i.colorFamilies.some((f) => nearColors.has(f))
  const hasPattern = (i: CatalogueItem) =>
    wantedPatterns.size > 0 && itemPatterns(i).some((p) => wantedPatterns.has(p))

  const tier1Raw =
    wantedColors.size > 0 && wantedPatterns.size > 0
      ? ranked.filter((i) => hasColor(i) && hasPattern(i))
      : wantedColors.size > 0
        ? ranked.filter((i) => hasColor(i))
        : ranked.filter((i) => hasPattern(i))

  const tier1Keys = new Set(tier1Raw.map(designColorKey))
  const tier2Raw =
    wantedColors.size > 0
      ? ranked.filter((i) => hasColor(i) && !tier1Keys.has(designColorKey(i)))
      : []

  const tier12Keys = new Set([...tier1Keys, ...tier2Raw.map(designColorKey)])
  const tier3Raw =
    wantedPatterns.size > 0
      ? ranked.filter(
          (i) =>
            hasPattern(i) &&
            !tier12Keys.has(designColorKey(i)) &&
            (nearColors.size === 0 || hasNearColor(i)),
        )
      : []

  // Visual comparison (photo vs product images), already ordered best first.
  // Looked up against visualPool (size/design/pieces/price applied, but NOT
  // the type filter) so a 7-piece set or quilt-cover mismatch never drops the
  // matched design silently.
  const orderedVisualPool = inStockFirst(visualPool)
  const byName = new Map<string, CatalogueItem>()
  for (const item of orderedVisualPool) {
    const key = normalizeMatchName(item.name)
    if (!byName.has(key)) byName.set(key, item)
  }
  const allByName = new Map<string, CatalogueItem[]>()
  for (const item of allItems) {
    const key = normalizeMatchName(item.name)
    const list = allByName.get(key)
    if (list) list.push(item)
    else allByName.set(key, [item])
  }

  const t0Raw: CatalogueItem[] = []
  const droppedMatchFacts: string[] = []
  const seenDropped = new Set<string>()
  for (const name of photo.matchNames ?? []) {
    const key = normalizeMatchName(name)
    const hit = byName.get(key)
    if (hit) {
      t0Raw.push(hit)
      continue
    }
    if (seenDropped.has(key)) continue
    const fullMatches = allByName.get(key)
    if (fullMatches && fullMatches.length > 0) {
      seenDropped.add(key)
      const sizes = sizesLine(fullMatches)
      droppedMatchFacts.push(
        sizes
          ? `The photo matches ${fullMatches[0].name}, which is not available in the requested size/price (available in: ${sizes}).`
          : `The photo matches ${fullMatches[0].name}, which is not available in the requested size/price.`,
      )
    }
  }
  const t0 = dedupeDesignColor(t0Raw)

  const t1 = dedupeDesignColor(tier1Raw)
  const t2 = dedupeDesignColor(tier2Raw)
  const t3 = dedupeDesignColor(tier3Raw)

  const picked: CatalogueItem[] = []
  const pickedKeys = new Set<string>()
  const addUpTo = (list: CatalogueItem[], max: number) => {
    let added = 0
    for (const item of list) {
      if (picked.length >= MAX_EXCERPTS || added >= max) break
      const key = designColorKey(item)
      if (pickedKeys.has(key)) continue
      pickedKeys.add(key)
      picked.push(item)
      added++
    }
  }

  addUpTo(t0, 3)
  addUpTo(t1, 2)
  addUpTo(t2, 2)
  addUpTo(t3, 2)
  // Fill any remaining slots up to MAX_EXCERPTS.
  addUpTo(t0, MAX_EXCERPTS)
  addUpTo(t1, MAX_EXCERPTS)
  addUpTo(t2, MAX_EXCERPTS)
  addUpTo(t3, MAX_EXCERPTS)

  const facts = [...priorFacts]
  if (t0.length > 0) {
    facts.push(
      `Closest match to the photo (visual comparison): ${t0
        .slice(0, 3)
        .map((i) => summarizeGroup(i, visualPool))
        .join('; ')}.`,
    )
    if (plan.types.length > 0) {
      for (const item of t0.slice(0, 3)) {
        if (matchesRequestedTypes(item, plan)) continue
        const detail = item.included ? `includes ${item.included}` : TYPE_SINGULAR[item.type]
        facts.push(`The photo matches ${item.name} (${detail}).`)
      }
    }
  }
  for (const fact of droppedMatchFacts) facts.push(fact)
  if (t1.length > 0) {
    facts.push(
      `Closest match (same colour and pattern): ${t1
        .slice(0, 2)
        .map((i) => summarizeGroup(i, pool))
        .join('; ')}.`,
    )
  }
  if (t2.length > 0) {
    facts.push(
      `Same colour, other patterns: ${t2
        .slice(0, 3)
        .map((i) => summarizeGroup(i, pool))
        .join('; ')}.`,
    )
  }
  if (t3.length > 0) {
    facts.push(
      `Same pattern, similar colours: ${t3
        .slice(0, 3)
        .map((i) => summarizeGroup(i, pool))
        .join('; ')}.`,
    )
  }

  const tierMatch: MatchLevel =
    t0.length > 0 || t1.length > 0
      ? 'exact'
      : t2.length > 0 || t3.length > 0
        ? 'partial'
        : 'none'
  const match: MatchLevel = baseMatch === 'none' ? 'none' : tierMatch
  const items = picked.length > 0 ? picked : dedupeDesignColor(ranked).slice(0, MAX_EXCERPTS)
  const scope = describeScope(plan)
  const photoMatchIds = t0.map((i) => i.id)

  return {
    items,
    facts,
    match,
    photoMatchIds: photoMatchIds.length > 0 ? photoMatchIds : undefined,
    headline:
      match === 'exact'
        ? 'Here is the closest match from our store:'
        : match === 'partial'
          ? `Here are the closest ${scope} in similar colours and patterns:`
          : `We don't have an exact match for ${scope}, but here are the closest options:`,
  }
}

export function formatCatalogueExcerpt(item: CatalogueItem): string {
  return [
    `id:${item.id}`,
    item.name,
    item.sku ? `SKU: ${item.sku}` : null,
    TYPE_SINGULAR[item.type],
    item.included ? `Includes: ${item.included}` : null,
    item.size ? `Size: ${item.size}` : null,
    item.colorName ? `Colour: ${item.colorName}` : null,
    item.material || materialLabel(item) ? `Material: ${item.material || materialLabel(item)}` : null,
    item.threadCount,
    item.priceLabel,
    item.inStock ? 'In stock' : 'Out of stock',
    item.permalink,
    item.imageUrl ? `Image URL (use [[IMAGE:${item.id}]] to send): yes` : null,
  ]
    .filter(Boolean)
    .join(' | ')
}

/** `{store}/checkout/?add-to-cart={id}` so checkout opens with this item in the cart. */
export function checkoutUrlFor(item: CatalogueItem): string | null {
  try {
    return `${new URL(item.permalink).origin}/checkout/?add-to-cart=${item.id}`
  } catch {
    return null
  }
}

/**
 * Deterministic reply when the customer wants to buy and the model handed
 * off or left the checkout link out. Name, address and payment are all
 * entered on the checkout page. No card details, no bare /checkout/.
 */
export function buildOrderReply(items: CatalogueItem[], quantity?: number | null): string {
  const pay = "Please don't send card details here."
  const chosen = items
    .slice(0, 3)
    .map((item) => ({ item, url: checkoutUrlFor(item) }))
    .filter((row): row is { item: CatalogueItem; url: string } => !!row.url)

  if (chosen.length === 0) {
    return 'Which product would you like to order? Send me the design name or product link.'
  }
  if (chosen.length === 1) {
    const { item, url } = chosen[0]
    const qty = quantity && quantity > 1 ? `\n\n${quantityNote(quantity)}` : ''
    return `Great choice! 😊 You can check out the ${item.name} (${item.priceLabel}) securely here:\n${url}${qty}\n\n${pay}`
  }
  const lines = chosen.map(({ item, url }) => `• ${orderLine(item, url)}`)
  return `Which one would you like? Each link opens checkout:\n\n${lines.join('\n')}\n\n${pay}`
}

export function quantityNote(quantity: number): string {
  return `Checkout starts with 1, so please change the quantity to ${quantity} in your cart.`
}

/** "Name — Queen — $89.00 — link" */
export function orderLine(item: CatalogueItem, url: string): string {
  return [item.name, item.size, item.priceLabel, url].filter(Boolean).join(' — ')
}

interface FilterStep {
  active: boolean
  hard: boolean
  test: (item: CatalogueItem) => boolean
  miss: (pool: CatalogueItem[]) => string
}

/**
 * Apply filters in order. A filter that would empty the pool is skipped
 * (the pool stays as the closest options) and explained in a fact.
 */
function runFilters(
  items: CatalogueItem[],
  steps: FilterStep[],
): { pool: CatalogueItem[]; facts: string[]; match: MatchLevel } {
  let pool = items
  const facts: string[] = []
  let hardMiss = false
  let softMiss = false
  for (const step of steps) {
    if (!step.active) continue
    const next = pool.filter(step.test)
    if (next.length > 0) {
      pool = next
      continue
    }
    facts.push(step.miss(pool))
    if (step.hard) hardMiss = true
    else softMiss = true
  }
  const match: MatchLevel = hardMiss ? 'none' : softMiss ? 'partial' : 'exact'
  return { pool, facts, match }
}

const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>()[\]]+/gi

/** Case, dash and spacing folded, so a quoted name matches the catalogue name. */
function normalizeName(text: string): string {
  return text.replace(/[\u2010-\u2014]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** The product a link points at: its product page or its checkout link. */
function itemForUrl(items: CatalogueItem[], url: string): CatalogueItem | undefined {
  const clean = url.replace(/[.,;:!?]+$/, '')
  const checkoutId = clean.match(/[?&]add-to-cart=(\d+)/i)?.[1]
  if (checkoutId) return items.find((item) => String(item.id) === checkoutId)
  const key = normalizePermalink(clean)
  return items.find((item) => normalizePermalink(item.permalink) === key)
}

/**
 * The catalogue product a relation question is about ("same colour, different
 * pattern"). Order: a product link in the quote, then the longest catalogue
 * name found in the quote, then the single product linked in the last bot turn.
 * Null when none of those names one product, so the caller asks which one.
 */
export function resolveAnchor(
  items: CatalogueItem[],
  anchorRef: string | null,
  anchorUrls: string[] = [],
  sizes: string[] = [],
): CatalogueItem | null {
  if (anchorRef) {
    for (const url of anchorRef.match(URL_IN_TEXT_RE) ?? []) {
      const hit = itemForUrl(items, url)
      if (hit) return hit
    }
    const quoted = normalizeName(anchorRef)
    let best: CatalogueItem | null = null
    for (const item of items) {
      const name = normalizeName(item.name)
      if (name.length < 6 || !quoted.includes(name)) continue
      if (!best || name.length > normalizeName(best.name).length) best = item
    }
    if (best) {
      // One name often covers several sizes; the one on screen is meant.
      const name = normalizeName(best.name)
      const twins = items.filter((i) => normalizeName(i.name) === name)
      if (twins.length < 2) return best
      const onScreen = new Set(anchorUrls.map(normalizePermalink))
      const sized = twins.filter((i) => i.sizeSlug != null && sizes.includes(i.sizeSlug))
      const pool = sized.length > 0 ? sized : twins
      return pool.find((i) => onScreen.has(normalizePermalink(i.permalink))) ?? pool.find((i) => i.inStock) ?? pool[0]
    }
  }
  const linked = new Map<string, CatalogueItem>()
  for (const url of anchorUrls) {
    const hit = itemForUrl(items, url)
    if (hit) linked.set(normalizePermalink(hit.permalink), hit)
  }
  return linked.size === 1 ? [...linked.values()][0] : null
}

/**
 * The customer pointed at one matched colourway ("this design only", or a
 * swipe-reply to the photo that named it). Other colours of the design
 * are a different product.
 */
function selectExactColorway(
  items: CatalogueItem[],
  anchor: CatalogueItem,
  plan: PlannedQuery,
): CatalogueSelection {
  const design = normalizeName(anchor.design)
  const color = (anchor.colorName ?? '').toLowerCase()
  const same = items.filter(
    (i) => normalizeName(i.design) === design && (i.colorName ?? '').toLowerCase() === color,
  )
  const pool = same.length > 0 ? same : [anchor]
  const sized =
    plan.sizeSlugs.length > 0
      ? pool.filter((i) => i.sizeSlug != null && plan.sizeSlugs.includes(i.sizeSlug))
      : pool
  const facts = [`The customer wants ${anchor.name}. Recommend only this colourway.`]
  if (plan.sizeSlugs.length > 0 && sized.length === 0) {
    facts.push(
      `${anchor.name} is not available in ${joinOr(plan.sizeSlugs.map(sizeLabel))}. Available in: ${sizesLine(pool) || 'no current sizes'}.`,
    )
  }
  return {
    items: inStockFirst(sized.length > 0 ? sized : pool).slice(0, MAX_EXCERPTS),
    facts,
    match: plan.sizeSlugs.length > 0 && sized.length === 0 ? 'partial' : 'exact',
    headline: `Here is ${anchor.name}:`,
  }
}

/**
 * Relation question about a known product. The anchor's type and size are
 * kept unless this turn states its own; the relation decides the core
 * filter. An empty core is an honest miss: a fact that says so, plus the
 * closest options, never a silent widening.
 */
function shownDesignsOf(
  items: CatalogueItem[],
  shownUrls: string[] | undefined,
): Set<string> {
  const shown = new Set((shownUrls ?? []).map(normalizePermalink))
  const designs = new Set<string>()
  for (const item of items) {
    if (shown.has(normalizePermalink(item.permalink))) {
      designs.add(normalizeName(item.design))
    }
  }
  return designs
}

function selectRelation(
  items: CatalogueItem[],
  plan: PlannedQuery,
  opts: SelectOptions,
): CatalogueSelection {
  const relation = plan.relation as PlannedRelation
  const anchor = resolveAnchor(items, plan.anchorRef ?? null, [...(opts.anchorUrls ?? []), ...(opts.shownUrls ?? [])], relation.kind === 'other_size' ? [] : plan.sizeSlugs)
  // "different products / patterns" with no single anchor: exclude every
  // design already shown and keep size/type from the plan.
  if (!anchor && relation.kind === 'other_design') {
    const shownDesigns = shownDesignsOf(items, opts.shownUrls)
    const typeNames: ProductType[] = plan.types.length > 0 ? plan.types : []
    const sizes = plan.sizeSlugs
    const typeOk = (i: CatalogueItem) =>
      typeNames.length === 0 || typeNames.includes(i.type)
    const sizeOk = (i: CatalogueItem) =>
      sizes.length === 0 || (i.sizeSlug != null && sizes.includes(i.sizeSlug))
    const colorOk = (i: CatalogueItem) =>
      !relation.keepColor ||
      plan.colors.length === 0 ||
      i.colorFamilies.some((f) => plan.colors.includes(f))
    const core = items.filter(
      (i) =>
        typeOk(i) &&
        sizeOk(i) &&
        colorOk(i) &&
        (shownDesigns.size === 0 || !shownDesigns.has(normalizeName(i.design))),
    )
    let fresh = core
    let relaxed = false
    if (relation.keepColor || plan.patterns?.length || plan.material || plan.maxPrice != null || plan.pieces != null) {
      const preferred = prefer(prefer(prefer(prefer(fresh,
        (i) => plan.pieces == null || i.pieces === plan.pieces),
        (i) => plan.maxPrice == null || (i.priceAmount != null && i.priceAmount <= plan.maxPrice)),
        (i) => !plan.material || materialKind(i) === plan.material),
        (i) => !plan.patterns?.length || hasPattern(i, plan.patterns))
      relaxed = !!plan.patterns?.length && fresh.length > 0 && !fresh.some((i) => hasPattern(i, plan.patterns!))
      fresh = preferred
    }
    if (plan.priceOrder) fresh = sortByPrice(fresh, plan.priceOrder === 'high')
    const fallbackPool = prefer(prefer(items.filter(typeOk), sizeOk), (i) => !shownDesigns.has(normalizeName(i.design)))
    const pool = inStockFirst(fresh.length > 0 ? fresh : fallbackPool)
    // One row per design so "different products" is not three colourways of one design.
    const picked = diversifyUnique(pool, MAX_EXCERPTS, (i) => normalizeName(i.design))
    const facts = [
      shownDesigns.size > 0
        ? `Customer wants different designs from the ${shownDesigns.size} already shown.`
        : 'Customer wants different designs / products.',
    ]
    if (plan.wantsPhotos) {
      facts.push(
        'Customer wants photos: include [[IMAGE:id]] for each recommended row that lists an Image URL (max 3). One short intro line only.',
      )
    }
    const notice = relaxed
      ? `Those were all our ${patternPhrase(plan.patterns!)} designs that fit. Here are some other styles:`
      : undefined
    if (notice) facts.push(`Every ${patternPhrase(plan.patterns!)} design that fits has been shown. Say so, then offer these other styles.`)
    return {
      items: picked,
      facts,
      match: core.length > 0 && !relaxed ? 'exact' : 'partial',
      headline: notice ?? 'Here are some other designs:',
      ...(notice ? { notice } : {}),
    }
  }
  if (!anchor) {
    return {
      items: [],
      facts: [
        'The product the customer means is not known from this chat. Ask which product they mean (name it, or swipe-reply to its photo). Do not guess and do not list products.',
      ],
      match: 'none',
      headline: '',
    }
  }

  const typeNames: ProductType[] = plan.types.length > 0 ? plan.types : [anchor.type]
  const typeOk = (i: CatalogueItem) => typeNames.includes(i.type)
  const sizes = plan.sizeSlugs.length > 0 ? plan.sizeSlugs : anchor.sizeSlug ? [anchor.sizeSlug] : []
  const sizeOk = (i: CatalogueItem) => sizes.length === 0 || (i.sizeSlug != null && sizes.includes(i.sizeSlug))
  const scope = `${sizes.length > 0 ? `${joinOr(sizes.map(sizeLabel))} ` : ''}${joinOr(typeNames.map((t) => TYPE_LABEL[t]))}`
  const anchorDesign = normalizeName(anchor.design)
  const sameDesign = (i: CatalogueItem) => normalizeName(i.design) === anchorDesign
  const sharesFamily = (i: CatalogueItem) => i.colorFamilies.some((f) => anchor.colorFamilies.includes(f))
  const anchorIsSame = (i: CatalogueItem) =>
    normalizePermalink(i.permalink) === normalizePermalink(anchor.permalink)
  const keepColor = relation.keepColor && anchor.colorFamilies.length > 0
  const colorWord = keepColor ? colorPhrase(anchor.colorFamilies) : ''
  const sharedBase = items.filter((i) => typeOk(i) && sizeOk(i))

  const common = [`The customer means ${anchor.name}.`]
  const byDesign = (i: CatalogueItem) => normalizeName(i.design)
  const hit = (
    core: CatalogueItem[],
    wants: string,
    headline: string,
    uniqueByDesign = false,
  ): CatalogueSelection => ({
    items: uniqueByDesign
      ? diversifyUnique(inStockFirst(core), MAX_EXCERPTS, byDesign)
      : diversify(inStockFirst(core), MAX_EXCERPTS),
    facts: [...common, wants, `Matching products: ${core.length}.`],
    match: 'exact',
    headline,
  })
  const miss = (
    closest: CatalogueItem[],
    wants: string,
    fact: string,
    headline: string,
    uniqueByDesign = false,
  ): CatalogueSelection => ({
    items: uniqueByDesign
      ? diversifyUnique(inStockFirst(closest), MAX_EXCERPTS, byDesign)
      : diversify(inStockFirst(closest), MAX_EXCERPTS),
    facts: [...common, wants, fact],
    match: 'none',
    headline,
  })

  switch (relation.kind) {
    case 'other_design': {
      const core = sharedBase.filter((i) => !sameDesign(i) && (!keepColor || sharesFamily(i)))
      const wants = keepColor
        ? `They want the same colour (${colorWord}) in a different pattern, in ${scope}.`
        : `They want a different pattern, in ${scope}.`
      const headline = keepColor
        ? `Here are other ${scope} in ${colorWord}:`
        : `Here are other ${scope} designs:`
      if (core.length > 0) return hit(core, wants, headline, true)
      const closest = sharedBase.filter((i) => !sameDesign(i))
      const names = distinctColorNames(closest, MAX_COLOR_NAMES).join(', ')
      return miss(
        closest,
        wants,
        keepColor
          ? `We do not have another pattern in ${colorWord} for ${scope}. Other patterns in ${scope} come in: ${names || 'no other colours'}.`
          : `We do not have another pattern in ${scope}.`,
        `We don't have another pattern in ${scope}, but here are the closest options:`,
        true,
      )
    }
    case 'other_color': {
      const core = items.filter(
        (i) =>
          sameDesign(i) &&
          typeOk(i) &&
          sizeOk(i) &&
          normalizeName(i.colorName ?? '') !== normalizeName(anchor.colorName ?? ''),
      )
      const wants = `They want ${anchor.design} in a different colour, in ${scope}.`
      const headline = `Here are ${anchor.design} in other colours:`
      if (core.length > 0) return hit(core, wants, headline)
      // The anchor is the product they already have; offer the rest of the design.
      const closest = items.filter((i) => sameDesign(i) && typeOk(i) && !anchorIsSame(i))
      const sizesOfDesign = sizesLine(opts.repliesBefore ? items.filter((i) => sameDesign(i) && typeOk(i)) : closest) || 'no current sizes'
      return miss(
        closest,
        wants,
        `${anchor.design} is not in another colour in ${scope}. ${anchor.design} comes in: ${sizesOfDesign}.`,
        `${anchor.design} is not in another colour in ${scope}, but here are its other options:`,
      )
    }
    case 'other_size': {
      const base = items.filter(
        (i) => typeOk(i) && sameDesign(i) && (sharesFamily(i) || i.colorFamilies.length === 0),
      )
      // The same colourway in the new size comes first, then other shades of the family.
      const sameColourway = (i: CatalogueItem) =>
        normalizeName(i.colorName ?? '') === normalizeName(anchor.colorName ?? '')
      const core = base
        .filter(sizeOk)
        .sort((a, b) => Number(sameColourway(b)) - Number(sameColourway(a)))
      const wants = `They want ${anchor.design} in ${joinOr(sizes.map(sizeLabel))}.`
      const headline = `Here is ${anchor.design} in ${joinOr(sizes.map(sizeLabel))}:`
      if (core.length > 0) return hit(core, wants, headline)
      return miss(
        base,
        wants,
        `${anchor.name} is not stocked in ${joinOr(sizes.map(sizeLabel))}. ${anchor.design} sizes available: ${sizesLine(base) || 'no current sizes'}.`,
        `${anchor.name} is not stocked in ${joinOr(sizes.map(sizeLabel))}, but here are its other sizes:`,
      )
    }
    case 'similar': {
      const score = (i: CatalogueItem) =>
        (sharesFamily(i) ? 2 : 0) +
        (i.patterns ?? []).filter((p) => (anchor.patterns ?? []).includes(p)).length
      const core = sharedBase
        .filter((i) => !anchorIsSame(i))
        .sort((a, b) => score(b) - score(a))
      const wants = `They want something similar to ${anchor.design}, in ${scope}.`
      const headline = `Here are similar ${scope}:`
      if (core.length > 0) return hit(core, wants, headline)
      return miss(
        [],
        wants,
        `Nothing else similar to ${anchor.name} is stocked in ${scope}.`,
        `Nothing else similar to ${anchor.name} is stocked in ${scope}.`,
      )
    }
    case 'cheaper': {
      const price = anchor.priceAmount
      const others = sharedBase.filter((i) => !anchorIsSame(i) && i.priceAmount != null)
      const core = others
        .filter((i) => price != null && (i.priceAmount as number) < price && (!opts.repliesBefore || i.inStock))
        .sort((a, b) => (a.priceAmount as number) - (b.priceAmount as number))
      const wants = `They want something cheaper than ${anchor.name}, in ${scope}.`
      const headline = `Here are cheaper ${scope}, lowest price first:`
      if (core.length > 0) return hit(core, wants, headline)
      if (opts.repliesBefore && price != null) {
        const said = `${anchor.name} at ${money(price)} is already our lowest price in ${scope}.`
        return {
          items: [anchor],
          facts: [...common, wants, `Nothing in ${scope} is cheaper than ${money(price)}. ${anchor.name} is already our lowest-priced option. Say so plainly and do not offer other products as cheaper.`],
          match: 'partial',
          headline: said,
          notice: said,
          answer: `${said}\n${anchor.permalink}`,
          focused: true,
        }
      }
      const closest = [...others].sort((a, b) => (a.priceAmount as number) - (b.priceAmount as number))
      const lowest = closest[0]?.priceAmount
      return miss(
        closest,
        wants,
        price == null
          ? `The price of ${anchor.name} is not listed, so cheaper options cannot be compared.`
          : `Nothing in ${scope} is cheaper than ${money(price)}. The lowest price there is ${lowest != null ? money(lowest) : 'unknown'}.`,
        `Nothing in ${scope} is cheaper than ${anchor.name}, but here are the lowest prices:`,
      )
    }
  }
}

const PILLOW_ONLY_REPLY =
  'Pillowcases and pillow covers are not sold on their own. They come inside our quilt cover sets and bedsheet sets. Tell me the size if you would like to see one of those sets.'

function unsupportedFacts(plan: PlannedQuery): string[] {
  if (plan.unsupportedProduct === 'pillowcase') {
    return [
      'Pillowcases and pillow covers are not sold separately. Say that plainly first. Do not list bedsheet sets, quilt cover sets, or any other product in this reply. Offer to show a set only if they ask for one.',
    ]
  }
  if (plan.unsupportedProduct === 'rajai') {
    return [
      'Jaipuri Rajai / Razai is not listed as a separate product on the live online catalogue. Tell the customer honestly and offer the closest alternatives we do stock (quilt cover sets, bedsheet sets, comforters). Do not invent a Rajai link or price.',
    ]
  }
  if (plan.unsupportedProduct === 'dohar') {
    return [
      'Dohar is not listed as a separate product on the live online catalogue. Tell the customer honestly and offer the closest alternatives we do stock (quilt cover sets, bedsheet sets, comforters). Do not invent a Dohar link or price.',
    ]
  }
  return []
}

function photoWantFact(plan: PlannedQuery): string[] {
  if (!plan.wantsPhotos) return []
  return [
    'Customer wants photos: include [[IMAGE:id]] for each recommended row that lists an Image URL (max 3). One short intro line only — captions carry name, price and link.',
  ]
}

/** Filter + facts for one plan, from the catalogue alone. */
function selectBase(
  items: CatalogueItem[],
  plan: PlannedQuery,
  opts: SelectOptions = {},
): CatalogueSelection {
  if (plan.unsupportedProduct === 'pillowcase') {
    return {
      items: [],
      facts: unsupportedFacts(plan),
      match: 'none',
      headline: PILLOW_ONLY_REPLY,
    }
  }
  if (items.length === 0) {
    return { items: [], facts: [], match: 'none', headline: '' }
  }
  if (plan.intent === 'none') {
    const facts = [...unsupportedFacts(plan), ...photoWantFact(plan)]
    if (facts.length === 0) return { items: [], facts: [], match: 'none', headline: '' }
    // Unsupported product with no filters: still surface a few alternatives.
    if (plan.unsupportedProduct) {
      return {
        items: diversify(inStockFirst(items), MAX_EXCERPTS),
        facts,
        match: 'none',
        headline: 'Here are a few products we do stock online:',
      }
    }
    return { items: [], facts, match: 'none', headline: '' }
  }

  if (plan.intent === 'browse') {
    const shown = new Set((opts.shownUrls ?? []).map(normalizePermalink))
    const stocked = inStockFirst(items)
    // Prefer products the customer has not already been shown.
    const unseen = stocked.filter((i) => !shown.has(normalizePermalink(i.permalink)))
    const pool = unseen.length >= MAX_EXCERPTS ? unseen : stocked
    const byType = new Map<ProductType, CatalogueItem[]>()
    for (const item of pool) {
      const list = byType.get(item.type) ?? []
      list.push(item)
      byType.set(item.type, list)
    }
    const lists = [...byType.values()].map((l) => diversify(l, MAX_EXCERPTS))
    const picked: CatalogueItem[] = []
    for (let i = 0; picked.length < MAX_EXCERPTS && lists.some((l) => i < l.length); i++) {
      for (const list of lists) if (list[i] && picked.length < MAX_EXCERPTS) picked.push(list[i])
    }
    const prices = items.map((i) => i.priceAmount).filter((p): p is number => p != null)
    const facts = [
      `Product types in the store: ${typesLine(items)}.`,
      `Sizes in the store: ${sizesLine(items)}.`,
    ]
    if (prices.length > 0) {
      facts.push(`Price range: ${money(Math.min(...prices))} to ${money(Math.max(...prices))}.`)
    }
    if (items.some((i) => i.type === 'comforter')) {
      facts.push('Comforters come in one Standard size.')
    }
    if (shown.size > 0) {
      facts.push(`Products already shown this chat: ${shown.size}. Prefer different designs.`)
    }
    if (plan.wantsPhotos) {
      facts.push(
        'Customer wants photos: include [[IMAGE:id]] for each recommended row that lists an Image URL (max 3). One short intro line only — captions carry name, price and link.',
      )
    }
    return {
      items: picked,
      facts,
      match: 'exact',
      headline: 'Here are a few of our current products:',
    }
  }

  const sizes = new Set(plan.sizeSlugs)
  const sizeStep: FilterStep = {
    active: plan.sizeSlugs.length > 0 && plan.intent !== 'sizes',
    hard: true,
    test: (i) =>
      (!!i.sizeSlug && sizes.has(i.sizeSlug)) ||
      (plan.comforterExplicit && i.type === 'comforter'),
    miss: (pool) =>
      `We do not stock ${describeScope(plan, { color: false, price: false, design: false })}. Sizes available: ${sizesLine(pool)}.`,
  }
  const typeStep: FilterStep = {
    active: plan.types.length > 0,
    hard: true,
    test: (i) => matchesRequestedTypes(i, plan),
    miss: (pool) =>
      `We do not stock ${describeScope(plan, { color: false, price: false, design: false })}. Available instead: ${typesLine(pool)}.`,
  }
  const designStep: FilterStep = {
    active: plan.designs.length > 0,
    hard: true,
    test: (i) => plan.designs.includes(i.design),
    miss: () => {
      const all = items.filter((i) => plan.designs.includes(i.design))
      return `${joinOr(plan.designs)} is not available as ${describeScope(plan, { design: false, color: false, price: false })}. ${joinOr(plan.designs)} comes in: ${sizesLine(all) || 'no current sizes'}.`
    },
  }
  const piecesStep: FilterStep = {
    active: plan.pieces != null,
    hard: false,
    test: (i) => i.pieces === plan.pieces,
    miss: (pool) => {
      const counts = [...new Set(pool.map((i) => i.pieces).filter((n): n is number => n != null))]
        .sort((a, b) => a - b)
        .map((n) => `${n}-piece`)
      return `No ${plan.pieces}-piece sets in this selection. Available: ${counts.join(', ') || 'none'}.`
    },
  }
  const colorStep: FilterStep = {
    active: plan.colors.length > 0 && plan.intent !== 'colors',
    hard: true,
    test: (i) => i.colorFamilies.some((f) => plan.colors.includes(f)),
    miss: (pool) =>
      `We do not have ${describeScope(plan, { price: false })}. Closest available colours for ${describeScope(plan, { color: false, price: false })}: ${distinctColorNames(pool, MAX_COLOR_NAMES).join(', ')}.`,
  }
  const priceStep: FilterStep = {
    active: plan.maxPrice != null,
    hard: false,
    test: (i) => i.priceAmount != null && i.priceAmount <= (plan.maxPrice as number),
    miss: (pool) => {
      const prices = pool.map((i) => i.priceAmount).filter((p): p is number => p != null)
      const low = prices.length > 0 ? money(Math.min(...prices)) : 'unknown'
      return `Nothing in ${describeScope(plan, { price: false })} is at or under ${money(plan.maxPrice as number)}. The lowest price there is ${low}.`
    },
  }

  const facts: string[] = []
  if (plan.types.includes('comforter') && plan.sizeSlugs.length > 0 && !plan.comforterExplicit) {
    facts.push('Comforters come in one Standard size, so they are not listed under a bed size.')
  } else if (plan.comforterExplicit) {
    const bedSizes = plan.sizeSlugs.filter((slug) => slug !== 'standard')
    facts.push(
      bedSizes.length > 0
        ? `The customer asked for ${joinOr(bedSizes.map(sizeLabel))}. Comforters come in one Standard size only. Say that first. Do not say a ${joinOr(bedSizes.map(sizeLabel))} comforter is out of stock or unavailable. Every comforter link is Standard.`
        : 'Comforters come in one Standard size.',
    )
  }

  if (plan.intent === 'colors') {
    const res = runFilters(items, [sizeStep, typeStep, designStep])
    const scope = describeScope(plan, { color: false, price: false })
    return {
      items: diversify(inStockFirst(res.pool), MAX_EXCERPTS),
      facts: [
        ...facts,
        ...res.facts,
        `Colours available for ${scope} (${res.pool.length} products):`,
        ...colorNamesByFamily(res.pool),
      ],
      match: res.match,
      headline: `Here are some ${scope} in different colours:`,
    }
  }

  if (plan.intent === 'sizes') {
    const anchor =
      plan.anchorRef != null || plan.designs.length === 0
        ? resolveAnchor(items, plan.anchorRef ?? null, opts.anchorUrls ?? [])
        : null
    if (anchor) {
      const anchorDesign = normalizeName(anchor.design)
      const pool = items.filter(
        (i) => normalizeName(i.design) === anchorDesign && i.type === anchor.type,
      )
      return {
        items: diversify(inStockFirst(pool), MAX_EXCERPTS, (i) => i.sizeSlug ?? i.design),
        facts: [
          ...facts,
          `The customer means ${anchor.name}.`,
          `Sizes available for ${anchor.design} ${TYPE_LABEL[anchor.type]}: ${sizesLine(pool)}.`,
        ],
        match: 'exact',
        headline: `Here is ${anchor.design} in the sizes we stock:`,
      }
    }
    const res = runFilters(items, [typeStep, designStep, colorStep])
    const scope = describeScope(plan, { size: false, price: false })
    const line = `Sizes available for ${scope}: ${sizesLine(res.pool)}.`
    return {
      items: diversify(inStockFirst(res.pool), MAX_EXCERPTS, (i) => i.sizeSlug ?? i.design),
      facts: [...facts, ...res.facts, line],
      match: res.match,
      headline: `Here are ${scope} in different sizes:`,
    }
  }

  if (plan.relation) return selectRelation(items, plan, opts)

  if (
    plan.intent === 'search' &&
    plan.anchorRef &&
    !plan.relation &&
    !plan.photo &&
    plan.designs.length === 0 &&
    plan.colors.length === 0
  ) {
    const anchor = resolveAnchor(items, plan.anchorRef, opts.anchorUrls ?? [])
    if (anchor) return selectExactColorway(items, anchor, plan)
  }

  if (plan.photo && plan.intent === 'search') {
    const res = runFilters(items, [sizeStep, typeStep, designStep, piecesStep, priceStep])
    const visualRes =
      typeStep.active
        ? runFilters(items, [sizeStep, designStep, piecesStep, priceStep])
        : res
    const photoText = photoQueryText(opts.customerTurns)
    return selectPhotoTiers(
      res.pool,
      plan,
      photoText,
      [...facts, ...res.facts],
      res.match,
      visualRes.pool,
      items,
    )
  }

  if (plan.intent === 'search' && plan.designs.length > 1) {
    return selectEachDesign(items, plan, [...facts, ...unsupportedFacts(plan), ...photoWantFact(plan)])
  }

  const materialStep: FilterStep = {
    active: !!plan.material && plan.designs.length === 0,
    hard: false,
    test: (i) => materialKind(i) === plan.material,
    miss: (pool) =>
      `No ${MATERIAL_LABEL[plan.material!]} options in ${describeScope(plan, { price: false })}. Available: ${materialsLine(pool) || 'material not listed'}.`,
  }
  const patternStep: FilterStep = {
    active: !!plan.patterns?.length && plan.designs.length === 0,
    hard: false,
    test: (i) => hasPattern(i, plan.patterns!),
    miss: () =>
      `We do not have ${patternPhrase(plan.patterns!)} designs in ${describeScope(plan)}. Say that plainly, then offer the closest options below.`,
  }
  const minStep: FilterStep = {
    active: plan.minPrice != null,
    hard: false,
    test: (i) => i.priceAmount != null && i.priceAmount >= (plan.minPrice as number),
    miss: () => `Nothing in that selection costs ${money(plan.minPrice as number)} or more; these cost less.`,
  }
  const res = runFilters(items, [sizeStep, typeStep, designStep, piecesStep, colorStep, materialStep, priceStep, patternStep, minStep])
  let pool = inStockFirst(res.pool)
  if (plan.priceOrder) pool = sortByPrice(pool, plan.priceOrder === 'high')
  if (plan.maxPrice != null) {
    pool = [...pool].sort(
      (a, b) =>
        Number(b.inStock) - Number(a.inStock) ||
        (a.priceAmount ?? Infinity) - (b.priceAmount ?? Infinity),
    )
  }
  const photoText = photoQueryText(opts.customerTurns)
  if (photoText) pool = rankPhotoMatches(pool, photoText)
  const scope = describeScope(plan)
  facts.push(...unsupportedFacts(plan), ...photoWantFact(plan))
  if (plan.intent === 'order') {
    return orderSelection(items, pool, res.match, facts, opts, plan)
  }
  if (!photoText && pool.length > 0 && !pool.some((i) => i.inStock)) {
    return soldOutSelection(items, pool, plan, scope, [...facts, ...res.facts])
  }
  if (res.match === 'exact') {
    facts.push(`Matching products: ${res.pool.length} ${scope}.`)
  }
  const notice = missNotice(res.facts, pool, plan)
  facts.push(...rangeFacts(pool))
  if (plan.measured && plan.sizeSlugs[0]) {
    facts.push(`Those mattress measurements are a standard Australian ${sizeLabel(plan.sizeSlugs[0])} size. Tell the customer that first.`)
  }
  if (plan.priceOrder === 'low') facts.push('The customer wants the cheapest options. These rows are the lowest-priced matches, cheapest first.')
  if (plan.priceOrder === 'high') facts.push('The customer wants the top of the range. These rows are the highest-priced matches, highest first. Describe them by price, material and contents only.')
  if (plan.sizeSlugs.length > 1) facts.push(`The customer needs more than one size (${plan.sizeSlugs.map(sizeLabel).join(' and ')}). Show at least one product in each size, on its own line with the size.`)
  if (plan.patterns?.length && res.match === 'exact') facts.push(`These rows have ${patternPhrase(plan.patterns)} designs.`)
  if (
    plan.types.length === 1 &&
    plan.types[0] === 'quilt_cover' &&
    !allowsQuiltInsideSheetSet(plan) &&
    pool.some((item) => item.type === 'quilt_cover')
  ) {
    facts.push(
      'These rows are quilt cover sets only. Do not send a bedsheet set. A 7-piece bedsheet set also includes a quilt cover, but mention that only if the customer asks for a full set.',
    )
  }
  const broad = plan.maxPrice == null && !plan.priceOrder && plan.designs.length === 0
  const picked = photoText
    ? pool.slice(0, MAX_EXCERPTS)
    : broad
      ? spread(pool, plan)
      : plan.priceOrder && plan.designs.length === 0
        ? diversify(pool, MAX_EXCERPTS, (i) => i.design)
        : diversify(pool, MAX_EXCERPTS)
  return {
    items: picked,
    facts: [...facts, ...res.facts],
    match: res.match,
    headline:
      res.match === 'none'
        ? `We don't have an exact match for ${scope}, but here are the closest options:`
        : notice
          ? `${notice} Here are the closest options:`
          : plan.priceOrder === 'low'
            ? `Here are our lowest-priced ${scope}:`
            : plan.priceOrder === 'high'
              ? `Here are our top-of-range ${scope}:`
              : picked.length === 1 && plan.designs.length > 0
                ? `Here is ${picked[0].name}:`
                : `Here are some ${scope} from our store:`,
    ...(notice ? { notice } : {}),
  }
}

/**
 * Everything that matches is sold out. Say so, keep the sold-out rows for
 * the restock waitlist, and offer in-stock products in the same bed size
 * (a queen set does not fit a king bed); other sizes of the design are a
 * fact only.
 */
function soldOutSelection(
  items: CatalogueItem[],
  soldOut: CatalogueItem[],
  plan: PlannedQuery,
  scope: string,
  facts: string[],
): CatalogueSelection {
  const types = new Set(soldOut.map((i) => i.type))
  const sizes = new Set(soldOut.map((i) => i.sizeSlug))
  const designs = new Set(soldOut.map((i) => normalizeName(i.design)))
  const families = new Set(soldOut.flatMap((i) => i.colorFamilies))
  const closeness = (i: CatalogueItem) =>
    Number(plan.pieces != null && i.pieces === plan.pieces) +
    Number(i.colorFamilies.some((f) => families.has(f)))
  const sameSize = items
    .filter((i) => i.inStock && types.has(i.type) && sizes.has(i.sizeSlug) && !designs.has(normalizeName(i.design)))
    .sort((a, b) => closeness(b) - closeness(a))
  const alternatives = diversifyUnique(sameSize, 3, (i) => normalizeName(i.design))
  const otherSizes = items.filter(
    (i) => i.inStock && types.has(i.type) && designs.has(normalizeName(i.design)) && !sizes.has(i.sizeSlug),
  )
  const verb = soldOut.length === 1 ? 'is' : 'are'
  const note = `Sorry, ${soldOut.length === 1 ? soldOut[0].name : `the ${scope}`} ${verb} out of stock right now.`
  const out = [
    ...facts,
    `Out of stock: all ${soldOut.length} matching ${scope} ${verb} sold out. Say that plainly first and do not present them as available. Offer to message the customer when they are back in stock.`,
  ]
  if (otherSizes.length > 0) {
    out.push(`The same design is in stock in other sizes: ${sizesLine(otherSizes)}. Mention this only as information; it will not fit a different bed size.`)
  }
  out.push(
    alternatives.length > 0
      ? `In stock in the same size instead: ${alternatives.map((i) => `${i.name} (${i.priceLabel})`).join('; ')}.`
      : 'Nothing similar is in stock in the same size right now.',
  )
  return {
    items: [...alternatives, ...soldOut.slice(0, Math.max(1, MAX_EXCERPTS - alternatives.length))],
    facts: out,
    match: 'partial',
    headline: alternatives.length > 0 ? `${note} Here is what we have in stock instead:` : note,
    soldOutNote: note,
  }
}

/**
 * Several designs in one ask ("Heritage Motif king and Olive Grove
 * comforter"). The size and type belong to different products, so each
 * design keeps only the filters it can meet instead of one product's
 * filters hiding the other.
 */
function selectEachDesign(
  items: CatalogueItem[],
  plan: PlannedQuery,
  facts: string[],
): CatalogueSelection {
  const perDesign: CatalogueItem[][] = []
  const lines: string[] = []
  let exact = true
  for (const design of plan.designs) {
    const own = items.filter((i) => i.design === design)
    if (own.length === 0) continue
    let pool = own
    const typed = pool.filter((i) => matchesRequestedTypes(i, plan))
    if (typed.length > 0) pool = typed
    if (plan.sizeSlugs.length > 0) {
      const sized = pool.filter(
        (i) => i.type === 'comforter' || (!!i.sizeSlug && plan.sizeSlugs.includes(i.sizeSlug)),
      )
      if (sized.length > 0) {
        pool = sized
      } else {
        exact = false
        lines.push(
          `${design} is not available in ${joinOr(plan.sizeSlugs.map(sizeLabel))}. It comes in: ${sizesLine(pool)}.`,
        )
      }
    }
    if (plan.colors.length > 0) {
      const colored = pool.filter((i) => i.colorFamilies.some((f) => plan.colors.includes(f)))
      if (colored.length > 0) pool = colored
    }
    const ranked = inStockFirst(pool)
    perDesign.push(ranked)
    const stocked = ranked.filter((i) => i.inStock)
    lines.push(
      stocked.length > 0
        ? `${design}: ${stocked.slice(0, 2).map((i) => `${i.name} (${i.priceLabel})`).join('; ')}.`
        : `${design}: out of stock right now (${ranked[0].name}). Say so plainly.`,
    )
  }
  if (perDesign.length === 0) {
    return { items: [], facts, match: 'none', headline: '' }
  }
  const picked: CatalogueItem[] = []
  for (let i = 0; picked.length < MAX_EXCERPTS && perDesign.some((l) => i < l.length); i++) {
    for (const list of perDesign) if (list[i] && picked.length < MAX_EXCERPTS) picked.push(list[i])
  }
  return {
    items: picked,
    facts: [
      ...facts,
      `The customer asked about ${perDesign.length} products. Answer each one with its name, size, price and link:`,
      ...lines,
    ],
    match: exact ? 'exact' : 'partial',
    headline: 'Here are the products you asked about:',
  }
}

const ORDER_LINKS = 3

/** Lowercase words only, so "5-Piece Set – Sky Blossom" matches "5 piece set sky blossom". */
function nameWords(text: string): string {
  return ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
}

function mentions(text: string, phrase: string | null): boolean {
  if (!phrase) return false
  const words = nameWords(phrase)
  return words.trim().length > 0 && nameWords(text).includes(words)
}

function linkedIn(all: CatalogueItem[], urls: readonly string[]): CatalogueItem[] {
  const out = new Map<number, CatalogueItem>()
  for (const url of urls) {
    const hit = itemForUrl(all, url)
    if (hit) out.set(hit.id, hit)
  }
  return [...out.values()]
}

/** Keep the subset that passes, unless that would leave nothing. */
function prefer(pool: CatalogueItem[], test: (item: CatalogueItem) => boolean): CatalogueItem[] {
  const next = pool.filter(test)
  return next.length > 0 ? next : pool
}

function namedColorways(pool: CatalogueItem[], text: string): CatalogueItem[] {
  return prefer(pool, (item) => mentions(text, item.colorName))
}

function sizeFits(item: CatalogueItem, sizes: string[]): boolean {
  return sizes.length === 0 || item.type === 'comforter' || (!!item.sizeSlug && sizes.includes(item.sizeSlug))
}

/** The one product a swipe-reply quotes, or null when the quote names several. */
function quotedItem(all: CatalogueItem[], quote: string): CatalogueItem | null {
  const linked = linkedIn(all, quote.match(URL_IN_TEXT_RE) ?? [])
  if (linked.length === 1) return linked[0]
  const named = all.filter((item) => item.name.length >= 6 && mentions(quote, item.name))
  if (named.length === 0) return null
  // Two sizes can share a name; the quoted size or price tells them apart.
  const narrowed = prefer(
    prefer(named, (item) => mentions(quote, item.size)),
    (item) => quote.includes(item.priceLabel.replace(/\s*AUD$/i, '')),
  )
  return narrowed.length === 1 ? narrowed[0] : null
}

/**
 * The product the latest message points at itself: a pasted link, a
 * swipe-reply, or a design name. It outranks anything shown earlier.
 * Null when the message names nothing specific.
 */
function explicitOrderChoice(
  all: CatalogueItem[],
  order: Omit<PlannedOrder, 'earlier'>,
  plan: PlannedQuery,
  cited: CatalogueItem[],
): { pool: CatalogueItem[]; facts: string[] } | null {
  const pasted = linkedIn(all, order.text.match(URL_IN_TEXT_RE) ?? [])
  if (pasted.length > 0) return { pool: pasted, facts: [] }

  const quoted = order.quote ? quotedItem(all, order.quote) : null
  const otherDesign = quoted && order.designs.some((d) => d !== quoted.design && mentions(order.text, d))
  if (quoted && !otherDesign) {
    if (sizeFits(quoted, order.sizeSlugs)) return { pool: [quoted], facts: [] }
    const resized = all.filter(
      (i) => i.design === quoted.design && i.colorName === quoted.colorName && sizeFits(i, order.sizeSlugs),
    )
    if (resized.length > 0) return { pool: resized, facts: [] }
    return {
      pool: [],
      facts: [`${quoted.name} is not available in ${joinOr(order.sizeSlugs.map(sizeLabel))}.`],
    }
  }
  if (order.designs.length === 0) return null

  const facts: string[] = []
  const pool: CatalogueItem[] = []
  const citedIds = new Set(cited.map((i) => i.id))
  for (const design of order.designs) {
    const family = all.filter((i) => i.design === design)
    if (family.length === 0) continue
    let pick = namedColorways(family, order.text)
    const colorNamed = family.some((i) => mentions(order.text, i.colorName))
    if (order.sizeSlugs.length > 0) {
      const sized = pick.filter((i) => sizeFits(i, order.sizeSlugs))
      if (sized.length === 0) {
        facts.push(
          `${design} is not available in ${joinOr(order.sizeSlugs.map(sizeLabel))}. Available in: ${sizesLine(pick)}.`,
        )
        continue
      }
      pick = sized
    }
    if (order.pieces != null) pick = prefer(pick, (i) => i.pieces === order.pieces)
    if (order.types.length > 0) {
      pick = prefer(pick, (i) =>
        matchesRequestedTypes(i, { types: order.types, pieces: order.pieces, photo: null }),
      )
    }
    if (!colorNamed && order.colors.length > 0) {
      pick = prefer(pick, (i) => i.colorFamilies.some((f) => order.colors.includes(f)))
    }
    // Earlier filters only narrow a choice that is still open.
    pick = prefer(pick, (i) => citedIds.has(i.id))
    pick = prefer(pick, (i) => sizeFits(i, plan.sizeSlugs))
    if (!colorNamed && order.colors.length === 0 && plan.colors.length > 0) {
      pick = prefer(pick, (i) => i.colorFamilies.some((f) => plan.colors.includes(f)))
    }
    pool.push(...inStockFirst(pick))
  }
  return { pool, facts }
}

function orderSelection(
  all: CatalogueItem[],
  filtered: CatalogueItem[],
  match: MatchLevel,
  priorFacts: string[],
  opts: SelectOptions,
  plan: PlannedQuery,
): CatalogueSelection {
  const focus = opts.repliesBefore ? focusOf(all, plan, opts) : null
  let cited = linkedIn(all, [...(opts.citedPermalinks ?? []), ...(opts.anchorUrls ?? [])])
  if (focus?.chosen) cited = [focus.chosen]
  else if (cited.length === 0 && focus) cited = focus.shown
  const citedIds = new Set(cited.map((i) => i.id))
  const order = plan.order ?? null
  let explicit = order ? explicitOrderChoice(all, order, plan, cited) : null
  if (!explicit && focus?.chosen && order) {
    const chosen = focus.chosen
    const fits =
      sizeFits(chosen, order.sizeSlugs) &&
      (order.colors.length === 0 || chosen.colorFamilies.some((c) => order.colors.includes(c))) &&
      (order.pieces == null || chosen.pieces === order.pieces) &&
      (order.types.length === 0 || order.types.includes(chosen.type as never))
    if (fits) explicit = { pool: [chosen], facts: [] }
  }
  if (!explicit && order?.earlier) {
    // A design named a few messages ago. If the bot has since shown only
    // other designs (alternatives), "this" means one of those.
    const movedOn = cited.length > 0 && !cited.some((i) => plan.designs.includes(i.design))
    if (!movedOn) explicit = explicitOrderChoice(all, order.earlier, plan, cited)
  }
  let pool = filtered
  let citedHit = false
  let facts = ['The customer wants to place an order.', ...priorFacts]
  if (explicit) {
    pool = explicit.pool
    citedHit = pool.length > 0
    facts = ['The customer wants to place an order.', ...explicit.facts]
  } else {
    const statesFilter =
      !!order &&
      (order.sizeSlugs.length > 0 ||
        order.colors.length > 0 ||
        order.types.length > 0 ||
        order.pieces != null)
    if (cited.length > 0) {
      const inFiltered = filtered.filter((item) => citedIds.has(item.id))
      if (inFiltered.length > 0) {
        pool = inFiltered
        citedHit = true
      } else if (!statesFilter) {
        pool = inStockFirst(cited)
        citedHit = true
      } else if (match === 'none') {
        pool = []
      }
    } else if (match === 'none') {
      pool = []
    } else if (opts.repliesBefore && !statesFilter && plan.designs.length === 0 && !plan.photo) {
      // Nothing has been shown yet, so any checkout link would be a guess.
      pool = []
    }
  }
  if (pool.length > 0 && !pool.some((i) => i.inStock)) {
    facts.push(`${pool[0].name} is out of stock right now. Say so plainly.`)
    pool = []
    citedHit = false
  } else {
    pool = pool.filter((i) => i.inStock)
  }
  const chosen = (new Set(pool.map((i) => i.design)).size > 1 && explicit ? diversify(pool, ORDER_LINKS, (i) => i.design) : pool).slice(0, ORDER_LINKS)
  const checkoutOnly =
    'The customer enters their name, delivery address and payment on the checkout page, so do not ask for them here. Do not ask for card details.'
  if (chosen.length === 0) {
    facts.push(
      'No product is selected yet. Ask which product they want. Do not invent a checkout link. Do not hand off.',
    )
  } else if (chosen.length === 1) {
    const item = chosen[0]
    const url = checkoutUrlFor(item)
    if (plan.quantity && item.priceAmount != null) {
      facts.push(`The customer wants ${plan.quantity} of this item. Checkout starts with 1, so tell them to change the quantity to ${plan.quantity} in the cart. The total before shipping is ${money(Math.round(item.priceAmount * plan.quantity * 100) / 100)}.`)
    }
    facts.push(
      url
        ? `Order this product: ${item.name} (${item.priceLabel}). Checkout link, with the item already added: ${url}. Do not hand off. Confirm the name, price, and this exact URL. ${checkoutOnly}`
        : `Order this product: ${item.name} (${item.priceLabel}). Do not hand off. Ask which product they want if this link cannot be built.`,
    )
  } else {
    facts.push(
      `More than one product still fits. Ask which one they want and list each with its size, price and checkout link below. Do not hand off. ${checkoutOnly}`,
    )
    for (const item of chosen) {
      const url = checkoutUrlFor(item)
      if (url) facts.push(orderLine(item, url))
    }
  }
  return {
    items: chosen,
    facts,
    match: chosen.length > 0 ? (citedHit || match === 'exact' ? 'exact' : match) : 'none',
    headline:
      chosen.length === 1
        ? `Checkout for ${chosen[0].name}:`
        : chosen.length > 1
          ? 'Which product should I add to checkout?'
          : 'Which product would you like to order?',
  }
}

const MATERIAL_LABEL: Record<MaterialWish, string> = { cotton: '100% cotton', cotton_feel: 'cotton-feel' }

function materialKind(item: CatalogueItem): MaterialWish | null {
  const text = `${item.material ?? ''} ${item.threadCount ?? ''}`
  if (/cotton[\s-]?feel|microfib/i.test(text)) return 'cotton_feel'
  if (/cotton/i.test(text)) return 'cotton'
  if (!text.trim() && item.blurb) {
    if (/cotton[\s-]?feel|microfib/i.test(item.blurb)) return 'cotton_feel'
    if (/100\s*%\s*(?:pure\s+)?cotton|pure cotton/i.test(item.blurb)) return 'cotton'
  }
  return null
}

function materialLabel(item: CatalogueItem): string | null {
  if (item.material) return item.material
  const kind = materialKind(item)
  return kind === 'cotton' ? '100% Cotton' : kind === 'cotton_feel' ? 'Cotton Feel' : null
}

function materialsLine(items: CatalogueItem[]): string {
  return [...new Set(items.map(materialLabel).filter(Boolean))].join(', ')
}

function hasPattern(item: CatalogueItem, wanted: string[]): boolean {
  return itemPatterns(item).some((p) => wanted.includes(p))
}

function patternPhrase(patterns: string[]): string {
  return joinOr(patterns.map((p) => (p === 'ornamental' ? 'traditional' : p)))
}

function sortByPrice(items: CatalogueItem[], highFirst: boolean): CatalogueItem[] {
  const price = (i: CatalogueItem) => i.priceAmount ?? (highFirst ? -Infinity : Infinity)
  return [...items].sort(
    (a, b) => Number(b.inStock) - Number(a.inStock) || (highFirst ? price(b) - price(a) : price(a) - price(b)),
  )
}

function priceSpan(items: CatalogueItem[]): [number, number] | null {
  const prices = items.map((i) => i.priceAmount).filter((p): p is number => p != null)
  return prices.length > 0 ? [Math.min(...prices), Math.max(...prices)] : null
}

function spanText([low, high]: [number, number]): string {
  return low === high ? money(low) : `${money(low)} to ${money(high)}`
}

function groupLabel(item: CatalogueItem): string {
  if (item.type === 'comforter') return 'comforter'
  const kind = item.type === 'quilt_cover' ? 'quilt cover set' : item.type === 'sheet_set' ? 'bedsheet set' : 'product'
  return item.pieces ? `${item.pieces}-piece ${kind}` : kind
}

/** Price, contents and material of each kind of set in the whole selection. */
function rangeFacts(pool: CatalogueItem[]): string[] {
  const stocked = prefer(pool, (i) => i.inStock)
  const span = priceSpan(stocked)
  if (!span || stocked.length < 2) return []
  const groups = new Map<string, CatalogueItem[]>()
  for (const item of stocked) {
    const key = groupLabel(item)
    groups.set(key, [...(groups.get(key) ?? []), item])
  }
  const facts = [`Prices across all in-stock matches: ${spanText(span)}.`]
  const rows = [...groups.entries()]
    .map(([label, list]) => ({ label, list, span: priceSpan(list) }))
    .filter((g): g is { label: string; list: CatalogueItem[]; span: [number, number] } => g.span != null)
    .sort((a, b) => a.span[0] - b.span[0])
    .slice(0, 6)
  for (const g of rows) {
    const included = g.list.find((i) => i.included)?.included
    const materials = materialsLine(g.list)
    facts.push(
      `- ${g.label}: ${spanText(g.span)}${included ? `; includes ${included}` : ''}${materials ? `; ${materials}` : ''}.`,
    )
  }
  return facts
}

/** A customer-facing sentence for a budget or set size that nothing meets. */
function missNotice(facts: string[], pool: CatalogueItem[], plan: PlannedQuery): string | undefined {
  const text = facts.join('\n')
  if (/is at or under/.test(text) && plan.maxPrice != null) {
    const span = priceSpan(prefer(pool, (i) => i.inStock))
    return `Sorry, we don't have ${describeScope(plan, { price: false })} at ${money(plan.maxPrice)} or less.${span ? ` They start at ${money(span[0])}.` : ''}`
  }
  if (/^No \d+-piece sets/m.test(text) && plan.pieces != null) {
    return `Sorry, we don't have ${plan.pieces}-piece sets in that selection.`
  }
  if (/We do not have .* designs in/.test(text) && plan.patterns?.length) {
    return `Sorry, we don't have ${patternPhrase(plan.patterns)} designs in that selection.`
  }
  if (/^No .* options in/m.test(text) && plan.material) {
    return `Sorry, we don't have ${MATERIAL_LABEL[plan.material]} options in that selection.`
  }
  return undefined
}

/**
 * A broad search shows one product from each price point and design, and
 * from each size asked for, so the first three rows are not one set type.
 */
function spread(pool: CatalogueItem[], plan: PlannedQuery): CatalogueItem[] {
  const inStock = pool.filter((i) => i.inStock)
  if (inStock.length <= 3) return diversify(pool, MAX_EXCERPTS)
  const stocked = prefer(inStock, (i) => i.sizeSlug != null)
  const rest = pool.filter((i) => !i.inStock)
  const keyOf = (i: CatalogueItem) => (plan.sizeSlugs.length > 1 ? (i.sizeSlug ?? '') : groupLabel(i))
  const groups = new Map<string, CatalogueItem[]>()
  for (const item of sortByPrice(stocked, false)) {
    const key = keyOf(item)
    groups.set(key, [...(groups.get(key) ?? []), item])
  }
  const lists = [...groups.values()]
  const out: CatalogueItem[] = []
  const designs = new Set<string>()
  for (let round = 0; out.length < MAX_EXCERPTS && round < MAX_EXCERPTS; round++) {
    for (const list of lists) {
      if (out.length >= MAX_EXCERPTS) break
      const next = list.find((i) => !designs.has(normalizeName(i.design)))
      if (!next) continue
      designs.add(normalizeName(next.design))
      out.push(next)
    }
  }
  if (out.length < MAX_EXCERPTS) {
    out.push(...diversify(stocked.filter((i) => !out.includes(i)), MAX_EXCERPTS - out.length))
  }
  return [...out, ...rest].slice(0, MAX_EXCERPTS)
}

function itemsIn(all: CatalogueItem[], text: string | undefined): CatalogueItem[] {
  return text ? linkedIn(all, text.match(URL_IN_TEXT_RE) ?? []) : []
}

/**
 * What the customer is looking at: the products in the newest bot reply
 * that showed any, and the one they picked ("the second one", a pasted link).
 */
function focusOf(
  all: CatalogueItem[],
  plan: PlannedQuery,
  opts: SelectOptions,
): { chosen: CatalogueItem | null; shown: CatalogueItem[] } {
  const trail = plan.trail ?? []
  const replies = opts.repliesBefore ?? []
  if (trail.length === 0 || replies.length !== trail.length) {
    return { chosen: null, shown: linkedIn(all, opts.anchorUrls ?? []) }
  }
  const lists = replies.map((r) => itemsIn(all, r))
  let chosen: CatalogueItem | null = null
  let shown: CatalogueItem[] = []
  trail.forEach((step, i) => {
    if (lists[i].length > 0) shown = lists[i]
    if (step.movesOn) chosen = null
    if (step.link) {
      const hit = itemForUrl(all, step.link)
      if (hit) chosen = hit
    }
    if (step.pick != null) {
      // "make it the last one" refers to the last list with several products.
      let list = shown
      for (let j = i; j >= 0; j--) {
        if (lists[j].length > 1) {
          list = lists[j]
          break
        }
      }
      const hit =
        step.pick === CHEAPEST_PICK || step.pick === PRICIEST_PICK
          ? sortByPrice(list.filter((x) => x.priceAmount != null), step.pick === PRICIEST_PICK)[0]
          : step.pick < 0
            ? list[list.length - 1]
            : list[step.pick]
      if (hit) chosen = hit
    }
  })
  return { chosen, shown }
}

const DETAIL_RULE: Record<DetailTopic, string> = {
  contents: 'They ask what is included. Answer only from the Includes field.',
  material: 'They ask about the fabric. Answer only from the Material and thread count fields. Cotton Feel is not 100% cotton.',
  care: 'They ask about washing or care. Answer only from care instructions given here or in the knowledge base.',
  fit: 'They ask about fit or measurements. Answer only from measurements given here or in the knowledge base.',
  comfort: 'They ask how it feels. Use only what the store description says. Make no health or allergy claims.',
  general: 'They ask for more about it. Answer briefly from these rows.',
}

const UNKNOWN_DETAIL = 'If that detail is not given, say you cannot confirm it and that our team can check if they ask to speak to someone. Never guess.'

function specFacts(items: CatalogueItem[], topic: DetailTopic | null | undefined): string[] {
  const facts: string[] = []
  const seen = new Set<string>()
  for (const item of items.slice(0, 3)) {
    if (topic === 'care' || topic === 'fit') {
      const spec = item.specs?.[topic]
      if (spec && !seen.has(spec)) {
        seen.add(spec)
        facts.push(`${item.name} ${topic === 'care' ? 'care' : 'measurements'}: ${spec}`)
      }
    } else if (item.blurb && !seen.has(item.design)) {
      seen.add(item.design)
      facts.push(`Store description of ${item.name}: ${item.blurb.slice(0, items.length === 1 ? 900 : 450)}`)
    }
  }
  if ((topic === 'care' || topic === 'fit') && facts.length === 0) {
    facts.push(
      `The product listing gives no ${topic === 'care' ? 'washing or care instructions' : 'measurements or mattress depth'}.`,
    )
  }
  return facts
}

function detailAnswer(item: CatalogueItem, topic: DetailTopic | null | undefined): string {
  const head = `${item.name}${item.size ? ` (${item.size})` : ''}`
  if (topic === 'contents' && item.included) return `${head} includes ${item.included}.`
  if (topic === 'material' && (item.threadCount || materialLabel(item))) {
    return `${head} is ${item.threadCount || materialLabel(item)}.`
  }
  if (topic === 'care' || topic === 'fit') {
    return item.specs?.[topic]
      ? `${head}: ${item.specs[topic]}`
      : `I can't confirm the ${topic === 'care' ? 'care instructions' : 'exact measurements'} for ${head} here. Ask to speak to our team and they can check for you.`
  }
  if (topic === 'comfort') return `I can't confirm that detail for ${head} here. Ask to speak to our team and they can check for you.`
  const bits = [item.threadCount || materialLabel(item), item.included ? `includes ${item.included}` : null, item.priceLabel]
  return `${head}: ${bits.filter(Boolean).join(', ')}. ${item.inStock ? 'It is in stock.' : 'It is out of stock right now.'}`
}

function focusSelection(
  all: CatalogueItem[],
  rows: CatalogueItem[],
  plan: PlannedQuery,
  chosen: boolean,
): CatalogueSelection {
  const items = rows.slice(0, MAX_EXCERPTS)
  const one = items.length === 1 ? items[0] : null
  const facts = [
    one
      ? `The customer is asking about ${one.name}${one.size ? ` in ${one.size}` : ''}. Answer about this product only.`
      : 'The customer is asking about the products already shown below. Answer about these only.',
  ]
  if (plan.pick != null && chosen) facts.push('They just picked this one from the list. Confirm it warmly with its name, size and price.')
  if (plan.detail) facts.push(DETAIL_RULE[plan.detail], ...specFacts(items, plan.detail), UNKNOWN_DETAIL)
  if (plan.recommend) facts.push(RECOMMEND_RULE, ...specFacts(items, 'comfort'))
  if (one) {
    const family = all.filter((i) => designColorKey(i) === designColorKey(one) && i.type === one.type && i.inStock)
    if (family.length > 1) facts.push(`This design is also in stock in: ${summarizeGroup(one, family)}.`)
  }
  const answer = items.slice(0, 3).map((i) => detailAnswer(i, plan.detail)).join('\n')
  return {
    items,
    facts: [...facts, ...photoWantFact(plan)],
    match: 'exact',
    headline: one ? `Here is ${one.name}:` : 'Here are the ones I showed you:',
    focused: true,
    answer,
  }
}

const RECOMMEND_RULE =
  'The customer wants a recommendation. Pick one product from these rows and give one or two reasons taken only from its material, thread count, contents, price or store description. Do not invent benefits.'

/** The sum of what the customer is looking at, before shipping. */
function totalSelection(seen: CatalogueItem[], turns: string[], chosen: boolean): CatalogueSelection | null {
  const priced = seen.filter((i) => i.priceAmount != null)
  if (priced.length === 0) return null
  const said = [...turns].reverse()
  const bySize = said.map(quantitiesBySize).find((q) => Object.keys(q).length > 0) ?? {}
  const latest = said[0] ?? ''
  const units = quantityOf(latest) ?? said.map(quantityOf).find((q) => q != null) ?? 1
  const sizes = new Set(priced.map((i) => i.sizeSlug))
  const perSize = sizes.size > 1 && sizes.size === priced.length
  const together = perSize || /\b(?:both|all|these|those|them|together)\b/i.test(latest)
  const base = { items: priced, match: 'exact' as const, headline: '', focused: true }
  if (!chosen && priced.length > 1 && !together) {
    const answer = `Which one would you like? ${priced.slice(0, 3).map((i) => `${i.name}: ${money(Math.round(i.priceAmount! * units * 100) / 100)}`).join('; ')} (before shipping).`
    return { ...base, facts: [`The customer asks for a total but has not chosen one product. These rows are alternatives, so do not add them up. Quantity: ${units}. Ask which one they want.`], answer }
  }
  const lines = priced.map((i) => {
    const n = (i.sizeSlug && bySize[i.sizeSlug]) || (priced.length === 1 ? units : 1)
    return { n, i, sum: Math.round(i.priceAmount! * n * 100) / 100 }
  })
  const total = money(Math.round(lines.reduce((a, l) => a + l.sum, 0) * 100) / 100)
  const rows = lines.map((l) => `${l.n} × ${l.i.name}${l.i.size ? ` (${l.i.size})` : ''}: ${money(l.sum)}`)
  return {
    ...base,
    facts: [`The customer asks for the total. Itemise it:\n${rows.join('\n')}\nTotal before shipping: ${total}. Say that shipping is added at checkout.`],
    answer: `${rows.join('\n')}\nTotal before shipping: ${total}.`,
  }
}

/** "too expensive" / "anything cheaper?" after seeing some products. */
function cheaperSelection(all: CatalogueItem[], plan: PlannedQuery, seen: CatalogueItem[]): CatalogueSelection | null {
  const span = priceSpan(seen)
  if (!span) return null
  const ceiling = span[0]
  const sizes = plan.sizeSlugs.length > 0 ? plan.sizeSlugs : [...new Set(seen.map((i) => i.sizeSlug).filter((s): s is string => !!s))]
  const types: ProductType[] = plan.types.length > 0 ? plan.types : [...new Set(seen.map((i) => i.type))]
  const base = all.filter((i) => i.inStock && i.priceAmount != null && (sizes.length === 0 || (i.sizeSlug != null && sizes.includes(i.sizeSlug))))
  // A cent less is not cheaper.
  const below = base.filter((i) => (i.priceAmount as number) <= ceiling * 0.95)
  const sameType = below.filter((i) => types.includes(i.type))
  const scope = describeScope({ ...plan, sizeSlugs: sizes.filter((s) => s !== 'standard'), designs: [], colors: [], maxPrice: null })
  if (below.length === 0) {
    const lowest = seen.find((i) => i.priceAmount === ceiling)!
    return {
      items: [lowest],
      facts: [`Nothing in ${scope} costs less than ${money(ceiling)}. ${lowest.name} is already our lowest-priced option. Acknowledge their concern kindly and say so. Do not offer a discount.`],
      match: 'partial',
      headline: `${lowest.name} at ${money(ceiling)} is already our lowest price in ${scope}.`,
      notice: `${lowest.name} at ${money(ceiling)} is already our lowest price in ${scope}.`,
      answer: `${lowest.name} at ${money(ceiling)} is already our lowest price in ${scope}.`,
      focused: true,
    }
  }
  let pool = sameType.length > 0 ? sameType : below
  if (plan.colors.length > 0) pool = prefer(pool, (i) => i.colorFamilies.some((f) => plan.colors.includes(f)))
  if (plan.material) pool = prefer(pool, (i) => materialKind(i) === plan.material)
  const items = diversify(sortByPrice(pool, false), MAX_EXCERPTS, (i) => i.design)
  return {
    items,
    facts: [
      `The customer finds ${money(ceiling)} too expensive. Acknowledge that briefly and show these cheaper options. Do not offer a discount.`,
      ...(sameType.length === 0 ? [`Nothing cheaper exists in the same product type; these are other types in the same size. Say so.`] : []),
    ],
    match: sameType.length > 0 ? 'exact' : 'partial',
    headline: `I understand. Here are some lower-priced ${scope}:`,
  }
}

/** Pure catalogue filter + facts for one plan. */
export function selectFromCatalogue(
  items: CatalogueItem[],
  plan: PlannedQuery,
  opts: SelectOptions = {},
): CatalogueSelection {
  if (items.length === 0 || plan.unsupportedProduct) return selectBase(items, plan, opts)

  if (plan.otherGoods) {
    const stem = plan.otherGoods.replace(/(?:es|s)$/, '')
    const sold = items.filter((i) => i.name.toLowerCase().includes(stem))
    if (sold.length > 0) {
      return {
        items: diversify(inStockFirst(sold), MAX_EXCERPTS),
        facts: [`Matching products: ${sold.length} ${plan.otherGoods}.`],
        match: 'exact',
        headline: `Here are our ${plan.otherGoods}:`,
      }
    }
    const range = joinOr([...new Set(items.map((i) => TYPE_LABEL[i.type]))].filter((t) => t !== TYPE_LABEL.other)).replace(/ or ([^,]*)$/, ' and $1')
    const answer = `Sorry, we don't sell ${plan.otherGoods} online right now.${range ? ` We stock ${range}.` : ''} Would you like to see some?`
    return {
      items: [],
      facts: [`The store does not sell ${plan.otherGoods}. Say so plainly and mention only what we do stock: ${range || 'bedding'}.`],
      match: 'none',
      headline: '',
      answer,
    }
  }

  if (opts.notify && opts.repliesBefore) {
    const soldOut = waitlistCandidates(items, opts)
    if (soldOut.length > 0) {
      return {
        items: soldOut,
        facts: [`The customer agreed to be told when ${soldOut[0].name} is back in stock. Confirm that and include [[WAITLIST:${soldOut[0].id}]].`],
        match: 'partial',
        headline: '',
        focused: true,
        answer: `Done! We'll let you know when ${soldOut[0].name} is back in stock. [[WAITLIST:${soldOut[0].id}]]`,
      }
    }
  }

  const live = opts.repliesBefore != null
  const { chosen, shown } = live ? focusOf(items, plan, opts) : { chosen: null, shown: [] }
  const seen = chosen ? [chosen] : shown
  const latest = plan.latest ?? ''
  const quoted = /\[Customer replied to:/i.test(opts.customerTurns?.[opts.customerTurns.length - 1] ?? '')

  if (live && plan.asksTotal && seen.length > 0) {
    const total = totalSelection(seen, opts.customerTurns ?? [], chosen != null)
    if (total) return total
  }
  if (live && plan.intent !== 'order' && plan.intent !== 'colors' && plan.intent !== 'sizes') {
    if (chosen && plan.pick != null && plan.pick < -1) return focusSelection(items, [chosen], plan, true)
    if (plan.relation && chosen && !plan.anchorRef) {
      return selectRelation(items, plan, { ...opts, anchorUrls: [chosen.permalink] })
    }
    if (!plan.relation) {
      const pasted = itemsIn(items, latest)
      if (pasted.length > 0) return focusSelection(items, pasted, plan, true)
      if (chosen && plan.pick != null) return focusSelection(items, [chosen], plan, true)
      if (chosen && plan.sameInOtherSize) {
        return selectRelation(items, { ...plan, types: [], relation: { kind: 'other_size', keepColor: false } }, { ...opts, anchorUrls: [chosen.permalink] })
      }
      if (plan.priceOrder === 'cheaper' && seen.length > 0 && !quoted) {
        const cheaper = cheaperSelection(items, plan, seen)
        if (cheaper) return cheaper
      }
      if (plan.followUpOnly && !quoted && !plan.anchorRef) {
        if (seen.length > 0) return focusSelection(items, seen, plan, chosen != null)
        if (plan.intent === 'none') return selectBase(items, plan, opts)
        const filtered = plan.sizeSlugs.length + plan.colors.length + plan.types.length + plan.designs.length > 0 || plan.maxPrice != null || plan.pieces != null
        if (!filtered && !plan.photo && !plan.recommend && !plan.wantsPhotos) {
          if (!plan.detail) return { items: [], facts: [], match: 'none', headline: '' }
        }
      }
    }
  }
  if (live && plan.intent === 'sizes' && chosen && !plan.anchorRef) {
    return selectBase(items, { ...plan, designs: [] }, { ...opts, anchorUrls: [chosen.permalink] })
  }

  if (live && plan.recommend && plan.intent === 'browse') {
    const hot = /\b(?:hot|summer|warm\s+weather|cool)/i.test(latest)
    const cold = /\b(?:cold|winter)\b/i.test(latest)
    const guess: PlannedQuery = {
      ...plan,
      intent: 'search',
      types: cold ? ['comforter'] : hot ? ['sheet_set'] : [],
      material: hot ? 'cotton' : null,
    }
    const picked = selectBase(items, guess, opts)
    return { ...picked, facts: [...picked.facts, RECOMMEND_RULE, ...specFacts(picked.items, 'comfort'), ...(plan.sizeSlugs.length === 0 ? ['Ask which bed size they need.'] : [])] }
  }
  const res = selectBase(items, plan.priceOrder === 'cheaper' ? { ...plan, priceOrder: 'low' } : plan, opts)
  if (plan.intent !== 'search' || plan.relation || plan.photo || res.items.length === 0) return res
  const topic = plan.detail ?? (plan.designs.length > 0 ? detailTopicOf(latest) : null)
  if (topic) {
    return {
      ...res,
      facts: [...res.facts, DETAIL_RULE[topic], ...specFacts(res.items, topic), UNKNOWN_DETAIL],
      focused: true,
      answer: res.soldOutNote ? undefined : detailAnswer(res.items[0], topic),
    }
  }
  if (plan.recommend) {
    return { ...res, facts: [...res.facts, RECOMMEND_RULE, ...specFacts(res.items, 'comfort')] }
  }
  return res
}

/** The sold-out product a "notify me" refers to. */
function waitlistCandidates(all: CatalogueItem[], opts: SelectOptions): CatalogueItem[] {
  const replies = opts.repliesBefore ?? []
  for (let i = replies.length - 1; i >= 0 && i >= replies.length - 3; i--) {
    const shown = itemsIn(all, replies[i]).filter((item) => !item.inStock)
    if (shown.length > 0) return shown.slice(0, 1)
  }
  const turns = opts.customerTurns ?? []
  const designs = [...new Set(all.map((i) => i.design))]
  for (let i = turns.length - 1; i >= 0 && i >= turns.length - 3; i--) {
    const earlier = planConversation(turns.slice(0, i + 1), { designs })
    if (earlier.designs.length === 0) continue
    const res = selectBase(all, { ...earlier, intent: 'search', relation: null }, {})
    const soldOut = res.items.filter((item) => !item.inStock && earlier.designs.includes(item.design))
    return res.soldOutNote || soldOut.length === res.items.length ? soldOut.slice(0, 1) : []
  }
  return []
}

const storeCache = new WeakMap<CatalogueSnapshot, StoreFacts>()

function storeFactsOf(snapshot: CatalogueSnapshot): StoreFacts {
  const cached = storeCache.get(snapshot)
  if (cached) return cached
  const items = snapshot.items
  const stocked = prefer(items, (i) => i.inStock)
  const types = [...new Set(stocked.map((i) => i.type))].filter((t) => t !== 'other').map((t) => TYPE_LABEL[t])
  const sizes = SIZE_ORDER.filter((s) => s !== 'standard' && stocked.some((i) => i.sizeSlug === s)).map(sizeLabel)
  const pieces = [...new Set(stocked.map((i) => i.pieces).filter((n): n is number => n != null))].sort((a, b) => a - b)
  const materials = materialsLine(stocked)
  const names = items.map((i) => i.name.toLowerCase()).join(' ')
  const facts: StoreFacts = {
    url: snapshot.storeUrl,
    summary: [
      types.length > 0 ? `The store sells${stocked.some((i) => i.type === 'other') ? '' : ' only'}: ${types.join(', ')}.` : '',
      sizes.length > 0 ? `Bed sizes: ${sizes.join(', ')}.` : '',
      pieces.length > 0 ? `Set sizes: ${pieces.map((n) => `${n}-piece`).join(', ')}.` : '',
      materials ? `Materials: ${materials}.` : '',
    ].filter(Boolean).join(' '),
    prices: [...new Set(items.map((i) => i.priceAmount).filter((p): p is number => p != null))],
    designs: snapshot.designs.map((d) => d.toLowerCase()),
    notSold: ['rajai', 'razai', 'dohar'].filter((w) => !names.includes(w)),
  }
  storeCache.set(snapshot, facts)
  return facts
}

function decryptSecret(ciphertext: string | null): string | null {
  if (!ciphertext) return null
  try {
    return decrypt(ciphertext)
  } catch (err) {
    console.error('[woocommerce] stored REST credential could not be decrypted:', err)
    return null
  }
}

function emptyRetrieval(configured: boolean): ProductRetrieval {
  return {
    configured,
    plan: planConversation([]),
    items: [],
    excerpts: [],
    facts: [],
    match: 'none',
    headline: '',
    isKnownPermalink: () => false,
  }
}

/**
 * The account's live catalogue snapshot. `snapshot` is null when no active
 * store is set up or the fetch fails. `configured` is true once an active
 * store exists. Never throws.
 */
export async function loadAccountCatalogue(
  db: SupabaseClient,
  accountId: string,
  loadSnapshot: typeof loadCatalogue = loadCatalogue,
): Promise<{ configured: boolean; snapshot: CatalogueSnapshot | null }> {
  let configured = false
  try {
    const { data, error } = await db
      .from('woocommerce_configs')
      .select('store_url, is_active, consumer_key, consumer_secret')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) {
      console.error('[woocommerce] config load failed:', error)
      return { configured: false, snapshot: null }
    }
    if (!data?.is_active || !data.store_url) return { configured: false, snapshot: null }
    configured = true

    let consumerKey = decryptSecret((data.consumer_key as string | null) ?? null)
    let consumerSecret = decryptSecret((data.consumer_secret as string | null) ?? null)
    if (!consumerKey || !consumerSecret) {
      consumerKey = null
      consumerSecret = null
    }

    const snapshot = await loadSnapshot({
      storeUrl: data.store_url as string,
      consumerKey,
      consumerSecret,
    })
    return { configured, snapshot }
  } catch (err) {
    console.error('[woocommerce] catalogue load failed:', err)
    return { configured, snapshot: null }
  }
}

/**
 * Plan + filter the live catalogue for the customer's recent turns.
 * Best-effort: config or fetch failures return an empty retrieval.
 */
export async function retrieveCatalogue(
  db: SupabaseClient,
  accountId: string,
  customerTurns: string[],
  opts: {
    loadSnapshot?: typeof loadCatalogue
    citedPermalinks?: string[]
    anchorUrls?: string[]
    shownUrls?: string[]
    repliesBefore?: string[]
    notify?: boolean
  } = {},
): Promise<ProductRetrieval> {
  const loaded = await loadAccountCatalogue(db, accountId, opts.loadSnapshot)
  const configured = loaded.configured
  const snapshot = loaded.snapshot
  if (!snapshot) {
    const empty = emptyRetrieval(configured)
    if (configured) {
      empty.facts = ['Catalogue temporarily unavailable — retry shortly.']
    }
    return empty
  }
  try {
    const plan = planConversation(customerTurns, { designs: snapshot.designs })
    const selection = selectFromCatalogue(snapshot.items, plan, {
      citedPermalinks: opts.citedPermalinks,
      customerTurns,
      anchorUrls: opts.anchorUrls,
      shownUrls: opts.shownUrls,
      repliesBefore: opts.repliesBefore,
      notify: opts.notify,
    })
    if (opts.notify && selection.answer?.includes('[[WAITLIST:')) plan.notify = true
    // Nothing shown to follow up on, or goods the store does sell.
    if (plan.intent !== 'none' && plan.followUpOnly && selection.items.length === 0 && selection.facts.length === 0) plan.intent = 'none'
    if (plan.otherGoods && selection.items.length > 0) plan.intent = 'search'
    if (plan.intent === 'none' && selection.focused && !plan.notify) plan.intent = 'search'
    return {
      configured,
      plan,
      ...selection,
      excerpts: selection.items.map((item) => {
        if (plan.intent !== 'order') return formatCatalogueExcerpt(item)
        const checkout = checkoutUrlFor(item)
        return checkout
          ? `${formatCatalogueExcerpt(item)} | Checkout: ${checkout}`
          : formatCatalogueExcerpt(item)
      }),
      isKnownPermalink: snapshot.isKnownPermalink,
      store: storeFactsOf(snapshot),
    }
  } catch (err) {
    console.error('[woocommerce] retrieveCatalogue failed:', err)
    return emptyRetrieval(configured)
  }
}
