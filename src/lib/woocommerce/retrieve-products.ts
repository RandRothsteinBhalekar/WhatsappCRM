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
import { planConversation, type PlannedQuery, type PlannedRelation } from './query-planner'

const MAX_EXCERPTS = 5
const MAX_COLOR_NAMES = 12

export type MatchLevel = 'exact' | 'partial' | 'none'

export interface CatalogueCustomer {
  name: string | null
  phone: string | null
}

export interface CatalogueSelection {
  items: CatalogueItem[]
  /** Short statements computed from the whole catalogue for the prompt. */
  facts: string[]
  /** exact = every filter met; partial = budget / piece count relaxed;
   *  none = requested size, type, design or colour is not stocked. */
  match: MatchLevel
  /** First line for a deterministic product-list reply. */
  headline: string
  /** Contact name and phone, when the caller loaded them for an order. */
  customer?: CatalogueCustomer | null
  /**
   * Catalogue ids of the closest visual matches on a customer-photo turn
   * (tier 0). Finalize sends only these as photos when set.
   */
  photoMatchIds?: number[]
  /** Set when every matching product is sold out; the reply must say so. */
  soldOutNote?: string
}

export interface SelectOptions {
  /** Permalinks already sent in the latest assistant message. */
  citedPermalinks?: string[]
  customer?: CatalogueCustomer | null
  /** Recent customer turns, used to rank a product-photo match. */
  customerTurns?: string[]
  /** Product links in the last bot reply; the anchor when a relation turn has no quote. */
  anchorUrls?: string[]
  /** Product links already shared earlier in this conversation (browse rotation). */
  shownUrls?: string[]
}

export interface ProductRetrieval extends CatalogueSelection {
  /** Account has an active WooCommerce store URL. */
  configured: boolean
  plan: PlannedQuery
  excerpts: string[]
  isKnownPermalink: (url: string) => boolean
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
  if (use.price && plan.maxPrice != null) out += ` at or under ${money(plan.maxPrice)}`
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
    item.material ? `Material: ${item.material}` : null,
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
 * off or left the checkout link out. No card details, no bare /checkout/.
 */
export function buildOrderReply(
  items: CatalogueItem[],
  customer?: CatalogueCustomer | null,
): string {
  const knownName = customer?.name?.trim() || null
  const knownPhone = customer?.phone?.trim() || null
  const details = knownName
    ? `I have your name as ${knownName}${knownPhone ? ` and phone ${knownPhone}` : ''}. Please reply with your delivery address.`
    : `Please reply with your full name and delivery address. ${
        knownPhone
          ? `We'll use ${knownPhone} unless you send a different number.`
          : "We'll use this WhatsApp number unless you send a different one."
      }`
  const pay = "Payment is on the checkout page — please don't send card details here."
  const chosen = items
    .slice(0, 3)
    .map((item) => ({ item, url: checkoutUrlFor(item) }))
    .filter((row): row is { item: CatalogueItem; url: string } => !!row.url)

  if (chosen.length === 0) {
    return `Which product would you like to order? ${details} ${pay}`
  }
  if (chosen.length === 1) {
    const { item, url } = chosen[0]
    return `You can check out the ${item.name} (${item.priceLabel}) here:\n${url}\n\n${details} ${pay}`
  }
  const lines = chosen.map(({ item, url }) => `• ${item.name} — ${item.priceLabel} — ${url}`)
  return `Which one should I add to checkout?\n\n${lines.join('\n')}\n\n${details} ${pay}`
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

const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>()]+/gi

/** Case, dash and spacing folded, so a quoted name matches the catalogue name. */
function normalizeName(text: string): string {
  return text.replace(/[\u2010-\u2014]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase()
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
): CatalogueItem | null {
  if (anchorRef) {
    for (const url of anchorRef.match(URL_IN_TEXT_RE) ?? []) {
      const key = normalizePermalink(url)
      const hit = items.find((item) => normalizePermalink(item.permalink) === key)
      if (hit) return hit
    }
    const quoted = normalizeName(anchorRef)
    let best: CatalogueItem | null = null
    for (const item of items) {
      const name = normalizeName(item.name)
      if (name.length < 6 || !quoted.includes(name)) continue
      if (!best || name.length > normalizeName(best.name).length) best = item
    }
    if (best) return best
  }
  const linked = new Map<string, CatalogueItem>()
  for (const url of anchorUrls) {
    const key = normalizePermalink(url)
    const hit = items.find((item) => normalizePermalink(item.permalink) === key)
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
  const anchor = resolveAnchor(items, plan.anchorRef ?? null, opts.anchorUrls ?? [])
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
    const pool = inStockFirst(core.length > 0 ? core : items.filter(typeOk))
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
    return {
      items: picked,
      facts,
      match: core.length > 0 ? 'exact' : 'partial',
      headline: 'Here are some other designs:',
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
      const sizesOfDesign = sizesLine(closest) || 'no current sizes'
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
        .filter((i) => price != null && (i.priceAmount as number) < price)
        .sort((a, b) => (a.priceAmount as number) - (b.priceAmount as number))
      const wants = `They want something cheaper than ${anchor.name}, in ${scope}.`
      const headline = `Here are cheaper ${scope}, lowest price first:`
      if (core.length > 0) return hit(core, wants, headline)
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

/** Pure catalogue filter + facts for one plan. */
export function selectFromCatalogue(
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

  const res = runFilters(items, [sizeStep, typeStep, designStep, piecesStep, colorStep, priceStep])
  let pool = inStockFirst(res.pool)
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
    return orderSelection(items, pool, res.match, facts, opts)
  }
  if (!photoText && pool.length > 0 && !pool.some((i) => i.inStock)) {
    return soldOutSelection(items, pool, plan, scope, [...facts, ...res.facts])
  }
  if (res.match === 'exact') {
    facts.push(`Matching products: ${res.pool.length} ${scope}.`)
  }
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
  return {
    items: photoText ? pool.slice(0, MAX_EXCERPTS) : diversify(pool, MAX_EXCERPTS),
    facts: [...facts, ...res.facts],
    match: res.match,
    headline:
      res.match === 'none'
        ? `We don't have an exact match for ${scope}, but here are the closest options:`
        : `Here are some ${scope} from our store:`,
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

function orderSelection(
  all: CatalogueItem[],
  filtered: CatalogueItem[],
  match: MatchLevel,
  priorFacts: string[],
  opts: SelectOptions,
): CatalogueSelection {
  const cited = new Set((opts.citedPermalinks ?? []).map((url) => normalizePermalink(url)))
  let pool = filtered
  let citedHit = false
  if (cited.size > 0) {
    const inFiltered = filtered.filter((item) => cited.has(normalizePermalink(item.permalink)))
    const anywhere = all.filter((item) => cited.has(normalizePermalink(item.permalink)))
    if (inFiltered.length > 0) {
      pool = inFiltered
      citedHit = true
    } else if (anywhere.length > 0) {
      pool = inStockFirst(anywhere)
      citedHit = true
    } else if (match === 'none') {
      pool = []
    }
  } else if (match === 'none') {
    pool = []
  }
  const chosen = pool.slice(0, ORDER_LINKS)
  const facts = ['The customer wants to place an order.', ...priorFacts]
  const name = opts.customer?.name?.trim()
  const phone = opts.customer?.phone?.trim()
  if (name) {
    facts.push(
      `Customer name on file: ${name}. Confirm it and only ask for the delivery address.`,
    )
  }
  if (phone) {
    facts.push(
      `Customer phone on file: ${phone}. Use this unless they send a different number.`,
    )
  }
  if (chosen.length === 0) {
    facts.push(
      'No product is selected yet. Ask which product they want. Do not invent a checkout link. Do not hand off.',
    )
  } else if (chosen.length === 1) {
    const item = chosen[0]
    const url = checkoutUrlFor(item)
    facts.push(
      url
        ? `Order this product: ${item.name} (${item.priceLabel}). Checkout link, with the item already added: ${url}. Do not hand off. Confirm the name, price, and this exact URL. Ask for their full name and delivery address. This WhatsApp number is the contact number unless they send another. Tell them to pay on the checkout page and not to send card details here.`
        : `Order this product: ${item.name} (${item.priceLabel}). Do not hand off. Ask which product they want if this link cannot be built.`,
    )
  } else {
    facts.push(
      'More than one product still fits. Ask which one they want and include each checkout link below. Do not hand off. Ask for their full name and delivery address. Do not ask for card details.',
    )
    for (const item of chosen) {
      const url = checkoutUrlFor(item)
      if (url) facts.push(`${item.name} — ${item.priceLabel} — ${url}`)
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
    customer: opts.customer ?? null,
  }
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
    customer?: CatalogueCustomer | null
    anchorUrls?: string[]
    shownUrls?: string[]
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
      customer: opts.customer,
      customerTurns,
      anchorUrls: opts.anchorUrls,
      shownUrls: opts.shownUrls,
    })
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
    }
  } catch (err) {
    console.error('[woocommerce] retrieveCatalogue failed:', err)
    return emptyRetrieval(configured)
  }
}
