/**
 * Turn recent customer WhatsApp messages into a catalogue filter plan.
 *
 * Each customer turn is read on its own, then merged latest-wins: size,
 * colour, type and budget each come from the newest turn that states
 * them, so "actually king" replaces an earlier "queen" instead of both
 * sticking. The last turn decides the intent:
 *   - search  — filter the catalogue (size / type / colour / price / design)
 *   - browse  — "what products do you have?", a varied sample
 *   - colors  — "what colours do you have?", list colour names
 *   - sizes   — "what sizes?", list sizes
 *   - order   — "place an order" / "checkout": keep earlier filters and
 *               send the customer to checkout with that item
 *   - none    — greeting, thanks, policy, human: no product block at all
 */
import type { ProductType } from './catalogue'
import { patternFamiliesOf } from './patterns'
import { parsePhotoAttributes } from '@/lib/ai/vision-describe'
import { parseMatchNames, parseQuotedText, stripMatchLines, stripQuoteLines } from './photo-match-line'

export type QueryIntent = 'search' | 'browse' | 'colors' | 'sizes' | 'order' | 'none'
export type WantedType = Exclude<ProductType, 'other'>

export interface PlannedPhoto {
  /** Ground colour families from the customer photo. */
  colors: string[]
  /** Pattern families from the customer photo. */
  patterns: string[]
  /**
   * Products the visual comparison matched to the photo, best first
   * (from the `[Closest catalogue match: ...]` line). Names only: they
   * never add colour, design, or size filters.
   */
  matchNames?: string[]
}

export interface PlannedQuery {
  intent: QueryIntent
  /** `pa_size` slugs (hard filter). */
  sizeSlugs: string[]
  /** Colour family keys from `COLOR_FAMILIES`. */
  colors: string[]
  /** Product types; empty = any. */
  types: WantedType[]
  /** Customer said "comforter" (comforters only come in Standard). */
  comforterExplicit: boolean
  /** Major-unit ceiling from "under 100", or null. */
  maxPrice: number | null
  /** Catalogue design names the customer named ("Heritage Motif"). */
  designs: string[]
  /** "7 piece" → 7. */
  pieces: number | null
  /** Attributes extracted from a product photo, when the active search is photo-driven. */
  photo?: PlannedPhoto | null
  /**
   * The customer is asking about a product they already have in mind
   * ("same colour, different pattern", "this in king", "anything cheaper").
   * The anchor product drives the search, not the filters above.
   */
  relation?: PlannedRelation | null
  /** The quote text naming the anchor product (the newest one), when there is one. */
  anchorRef?: string | null
}

export type RelationKind = 'other_design' | 'other_color' | 'other_size' | 'similar' | 'cheaper'

export interface PlannedRelation {
  kind: RelationKind
  /** other_design only: "same colour, different pattern" keeps the anchor's colour family. */
  keepColor: boolean
}

export interface PlanOptions {
  /** Design names from the catalogue snapshot, longest first. */
  designs?: string[]
}

interface TurnSignals {
  sizeSlugs: string[]
  colors: string[]
  types: WantedType[]
  comforterExplicit: boolean
  maxPrice: number | null
  designs: string[]
  pieces: number | null
  photo: PlannedPhoto | null
  isPhoto: boolean
  genericBedding: boolean
  asksColors: boolean
  asksSizes: boolean
  asksBrowse: boolean
  asksOrder: boolean
  followUp: boolean
  nonProduct: boolean
  /** Swipe-reply quote text on this turn, or null. */
  quoteText: string | null
  /** The turn points at a product: a quote, or "this / that / it / same". */
  referential: boolean
  /** Relation wording on this turn, before the anchor is known. */
  relationKind: RelationKind | null
  /** "same colour" wording (keeps the anchor's colour family). */
  sameColor: boolean
}

const MAX_TURNS = 6

/** Longest-first so "super king" wins over "king". */
const SIZE_PATTERNS: { re: RegExp; slug: string }[] = [
  { re: /\bsuper[\s-]?kings?\b/gi, slug: 'super-king' },
  { re: /\bking[\s-]?singles?\b/gi, slug: 'king-single' },
  { re: /\bkings?\b/gi, slug: 'king' },
  { re: /\bqueens?\b/gi, slug: 'queen' },
  { re: /\bdoubles?\b/gi, slug: 'double' },
  { re: /\bsingles?\b/gi, slug: 'single' },
]

const TYPE_PATTERNS: {
  re: RegExp
  types: WantedType[]
  comforter?: boolean
  skipWhen?: WantedType
}[] = [
  {
    re: /\bbed[\s-]?spreads?\b|\bcoverlets?\b|\bduvets?(?:\s+covers?)?\b|\bdoonas?(?:\s+covers?)?\b/gi,
    types: ['quilt_cover', 'comforter'],
  },
  { re: /\bquilts?(?:\s+covers?)?\b/gi, types: ['quilt_cover'] },
  { re: /\bcomforters?\b/gi, types: ['comforter'], comforter: true },
  {
    re: /\bbed[\s-]?sheets?\b|\bsheet\s+sets?\b|\b(?:fitted|flat)\s+sheets?\b|\bsheets?\b/gi,
    types: ['sheet_set'],
  },
  // Quilt-cover sets include pillowcases. Only a pillowcase-only ask is a sheet set.
  { re: /\bpillow\s*cases?\b/gi, types: ['sheet_set'], skipWhen: 'quilt_cover' as const },
]

/** Words a customer uses for each family (catalogue shade words live in colors.ts). */
const CUSTOMER_COLOR_WORDS: Record<string, string[]> = {
  orange: ['orange', 'peach', 'terracotta', 'rust', 'coral', 'apricot', 'amber', 'marigold', 'tangerine'],
  pink: ['pink', 'blush', 'rose', 'magenta', 'fuchsia'],
  blue: ['blue', 'navy', 'azure', 'indigo', 'cobalt'],
  teal: ['teal', 'turquoise', 'aqua'],
  green: ['green', 'sage', 'mint', 'olive', 'emerald'],
  grey: ['grey', 'gray', 'silver', 'slate', 'charcoal'],
  white: ['white', 'ivory', 'cream', 'off[\\s-]?white'],
  beige: ['beige', 'neutral', 'sand', 'taupe', 'nude'],
  purple: ['purple', 'violet', 'lilac', 'lavender', 'mauve', 'plum'],
  yellow: ['yellow', 'gold', 'golden', 'mustard'],
  red: ['red', 'maroon', 'burgundy', 'crimson', 'wine'],
  black: ['black', 'noir'],
  brown: ['brown', 'chocolate', 'mocha'],
  multi: ['multi[\\s-]?colou?r(?:ed)?', 'colou?rful'],
}

const COLOR_PATTERNS: { re: RegExp; family: string }[] = Object.entries(
  CUSTOMER_COLOR_WORDS,
).map(([family, words]) => ({
  re: new RegExp(`\\b(?:${words.join('|')})s?\\b`, 'gi'),
  family,
}))

/** Print colours. A white motif on a coloured ground is not a white product. */
const NEUTRAL_PRINT_COLORS = new Set(['white', 'beige', 'grey'])
const SATURATED_COLORS = new Set(
  Object.keys(CUSTOMER_COLOR_WORDS).filter((family) => !NEUTRAL_PRINT_COLORS.has(family)),
)

function colorFamiliesIn(source: string): string[] {
  const found: string[] = []
  let rest = source
  for (const { re, family } of COLOR_PATTERNS) {
    const next = stripAll(rest, re)
    if (next.matched) pushUnique(found, [family])
    rest = next.text
  }
  return found
}

const PRICE_RE =
  /\b(?:under|below|less\s+than|up\s+to|upto|max(?:imum)?|within|budget(?:\s+of)?|cheaper\s+than)\s*(?:aud\s*)?\$?\s*(\d+(?:\.\d+)?)/gi

const PIECES_RE = /\b(\d+)\s*-?\s*(?:piece|pc|pcs)\b/i
/** A styled photo is not a size the customer asked for. */
const PHOTO_BLOCK_RE = /\[Photo looks like:([\s\S]*?)\]/gi
const PHOTO_TURN_MARKER_RE = /Customer sent a product photo|\[Photo looks like:/i
/**
 * "shown on a double-sized bed" is how the photo was styled. "King Quilt
 * Cover" printed in a title is the product size and still counts.
 */
const BED_LOOK_RE =
  /\b(?:shown|styled|displayed|pictured|photographed)(?:\s+\w+){0,6}\s+on\s+(?:a\s+|an\s+)?(?:super[\s-]?kings?|king[\s-]?singles?|kings?|queens?|doubles?|singles?)[\s-]?sized?\s+beds?\b|\b(?:super[\s-]?kings?|king[\s-]?singles?|kings?|queens?|doubles?|singles?)[\s-]?sized\s+beds?\b/gi
const GENERIC_BEDDING_RE =
  /\bbedding\b|\bbed\s+linen\b|\blinens?\b|\bbeds?\b|\bcotton\b|\bmicrofib(?:er|re)\b|\bthread\s*count\b|\b\d{3}\s*tc\b|\b3d\b|\bsets?\b/i

const MIXED_RE = /\bmixed\s+colou?rs?\b|\bvariety\b|\bdifferent\s+(?:designs|styles|products)\b/i
const BROWSE_RE =
  /\bcatalog(?:ue)?\b|\bwhat\s+(?:do\s+you|products?|items?|else|all)\b[^?]*\b(?:sell|have|offer|stock|carry|products?|items?)\b|\bwhat\s+products?\b|\bshow\s+me\s+(?:some|all|your|what|the)\b|\ball\s+(?:your\s+)?products?\b|\byour\s+(?:range|collection|products)\b|\bnew\s+arrivals?\b|\bbest[\s-]?sellers?\b|\bwhat\s+(?:do\s+)?you\s+(?:sell|have|offer)\b|\b(?:what|which|any|other|more|list|different|difference|kind\s+of|type\s+of)\s+(?:\w+\s+)?designs?\b/i
/** Relation wording: "same colour, different pattern" and friends. */
const REFERENCE_RE = /\b(?:same|this|that|these|those|it)\b/i
const SAME_COLOR_RE = /\bsame\s+(?:colou?rs?|shades?|tones?)\b|\b(?:this|that|it)\s+(?:colou?r|shade|tone)\b/i
const OTHER_DESIGN_RE =
  /\b(?:different|other|another|new)\s+(?:patterns?|designs?|prints?|styles?|motifs?)\b/i
const OTHER_COLOR_RE = /\b(?:different|other|another|new)\s+colou?rs?\b/i
// "in similar pattern" names a pattern filter, not a similar-product search.
const SIMILAR_RE =
  /\bsimilar\b(?!\s+(?:patterns?|designs?|prints?|styles?|motifs?|colou?rs?|shades?))|\bsomething\s+like\b|\blike\s+(?:this|that|it)\b|\balike\b/i
const CHEAPER_RE =
  /\bcheaper\b|\bcheapest\b|\bless\s+expensive\b|\blower\s+(?:price|cost)\b|\bmore\s+affordable\b/i

function relationKindOf(source: string, hasSize: boolean): RelationKind | null {
  if (CHEAPER_RE.test(source)) return 'cheaper'
  if (SIMILAR_RE.test(source)) return 'similar'
  if (OTHER_DESIGN_RE.test(source)) return 'other_design'
  if (OTHER_COLOR_RE.test(source)) return 'other_color'
  if (hasSize) return 'other_size'
  return null
}

const COLOR_WORD_RE = /\bcolou?rs?\b|\bshades?\b/i
const SIZE_WORD_RE = /\bsizes?\b/i
const FACET_QUESTION_RE =
  /\b(?:what|which|other|different|available|more|any|all|list|options?|have|got|come|comes)\b/i

const GREETING_RE = /^\s*(?:hi+|hello|hey+|hiya|good\s+(?:morning|afternoon|evening|day)|namaste|yo|g'?day)\b/i
const THANKS_RE =
  /\b(?:thanks?|thank\s*you|thx|ty|cheers|appreciate|great|perfect|awesome|ok(?:ay)?|cool|bye|goodbye|noted)\b/i
const POLICY_RE =
  /\b(?:return|returns|refund|exchange|shipping|ship|deliver(?:y|ies)?|track(?:ing)?|order|payment|pay|afterpay|warranty|policy|address|hours|open|location|contact|email|phone)\b/i
const HUMAN_RE =
  /\b(?:human|person|agent|someone|somebody|staff|manager|call\s+me|speak|talk)\b/i
/** "where is my order" / "track my order" — support, not a new purchase. */
const ORDER_STATUS_RE =
  /\b(?:where(?:'s|\s+is)|where\s+are|track(?:ing)?|status|cancel(?:led|ed)?|refund)\b[^.?!]{0,48}\border\b|\border\s+(?:status|tracking|number|update)\b|\b(?:track|cancel|refund)\s+(?:my\s+)?order\b/i
/** Buying the item already discussed. "check out the range" is browsing, not checkout. */
const ORDER_RE =
  /\b(?:plac(?:e|ing)(?:\s+(?:an|the))?\s+order|(?:need|want|like|ready)\s+to\s+(?:place\s+)?(?:an\s+|the\s+)?order|(?:i(?:['’]d| would)\s+like|i(?:['’]ll| will))\s+(?:to\s+)?(?:place\s+(?:an|the)\s+)?order|buy\s+(?:this|it|the|that)|i(?:['’]ll| will)\s+take\s+(?:it|this|that)(?:\s+one)?|purchase\s+(?:this|it|the|that)|check\s*-?\s*out\b(?!\s+(?:the|your|these|those|our|some)))/i
const FOLLOW_UP_RE =
  /\b(?:links?|url|price|prices|cost|how\s+much|cheaper|cheapest|expensive|available|availability|stock|send|show|more|other|another|options?|that\s+one|this\s+one|it|them|those|these|which\s+one|recommend|suggest|similar|any)\b/i

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function stripAll(text: string, re: RegExp): { text: string; matched: boolean } {
  re.lastIndex = 0
  const next = text.replace(re, ' ')
  re.lastIndex = 0
  return { text: next, matched: next !== text }
}

function pushUnique<T>(list: T[], values: T[]): void {
  for (const v of values) if (!list.includes(v)) list.push(v)
}

function analyseTurn(raw: string, opts: PlanOptions): TurnSignals {
  const isPhoto = PHOTO_TURN_MARKER_RE.test(raw)
  const matchNames = parseMatchNames(raw)
  // The swipe-reply quote names the product the customer means. Its design
  // counts below; its colours and sizes are the product's, not the request's.
  const quoted = parseQuotedText(raw)
  // Match lines name catalogue products; they must not read as the customer's words.
  const normalized = stripQuoteLines(stripMatchLines(` ${raw.replace(/[\u2010-\u2014]/g, '-')} `))

  // Extract `[Photo looks like: ...]` bodies separately from the customer's caption.
  const photoBodies: string[] = []
  PHOTO_BLOCK_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = PHOTO_BLOCK_RE.exec(normalized)) !== null) {
    if (m[1]?.trim()) photoBodies.push(m[1].trim())
  }
  PHOTO_BLOCK_RE.lastIndex = 0
  const photoBody = photoBodies.join('\n')
  const parsedPhoto = photoBody ? parsePhotoAttributes(photoBody) : null
  const hasStructuredPhoto = !!(
    parsedPhoto &&
    (parsedPhoto.type || parsedPhoto.color || parsedPhoto.pattern || parsedPhoto.title)
  )

  let captionOnly = normalized.replace(PHOTO_BLOCK_RE, ' ')
  PHOTO_BLOCK_RE.lastIndex = 0
  // Caption + printed Title (never the rest of the vision prose) drives size,
  // design, piece count, and facet/order questions.
  const captionAndTitle = parsedPhoto?.title
    ? `${captionOnly} ${parsedPhoto.title}`
    : captionOnly

  let text = normalized

  const designs: string[] = []
  let designSource = captionAndTitle
  for (const design of opts.designs ?? []) {
    if (design.trim().split(/\s+/).length < 2) continue
    const pattern = `\\b${escapeRe(design).replace(/\s+/g, '\\s*')}\\b`
    const re = new RegExp(pattern, 'gi')
    const next = stripAll(designSource, re)
    const quotedHit = quoted != null && new RegExp(pattern, 'i').test(quoted)
    if (next.matched || quotedHit) {
      pushUnique(designs, [design])
      designSource = next.text
      captionOnly = stripAll(captionOnly, re).text
      text = stripAll(text, re).text
    }
  }

  let maxPrice: number | null = null
  PRICE_RE.lastIndex = 0
  for (const match of captionOnly.matchAll(PRICE_RE)) {
    const n = Number(match[1])
    if (Number.isFinite(n)) maxPrice = maxPrice == null ? n : Math.min(maxPrice, n)
  }
  text = stripAll(text, PRICE_RE).text

  // "5-piece" inside the vision line is a guess, same as a guessed bed size.
  // A count the customer typed in the caption still counts.
  const piecesMatch = captionOnly.match(PIECES_RE)
  const pieces = piecesMatch ? Number(piecesMatch[1]) : null

  // For structured vision output, only caption + Title can supply a size.
  // For legacy prose, strip "shown on a double-sized bed" while keeping printed titles.
  let sizeSource = hasStructuredPhoto
    ? captionAndTitle
    : text.replace(BED_LOOK_RE, ' ')
  BED_LOOK_RE.lastIndex = 0
  const sizeSlugs: string[] = []
  for (const { re, slug } of SIZE_PATTERNS) {
    const inCaption = stripAll(sizeSource, re)
    if (inCaption.matched) pushUnique(sizeSlugs, [slug])
    sizeSource = inCaption.text
    text = stripAll(text, re).text
  }

  const types: WantedType[] = []
  let comforterExplicit = false
  // Guessed `Type:` from a fabric close-up is unreliable (the same photo can
  // read as "fitted sheet" or "quilt cover set"). Only caption + printed Title
  // can set a hard type filter, same as size and piece count above.
  const typeSource = hasStructuredPhoto ? captionAndTitle : text
  let typeRest = typeSource
  for (const { re, types: mapped, comforter, skipWhen } of TYPE_PATTERNS) {
    const next = stripAll(typeRest, re)
    if (next.matched && !(skipWhen && types.includes(skipWhen))) {
      pushUnique(types, mapped)
      if (comforter) comforterExplicit = true
    }
    typeRest = next.text
    text = stripAll(text, re).text
  }

  const mixed = MIXED_RE.test(captionOnly)
  const colors: string[] = []
  let photoColors: string[] = []
  if (!mixed) {
    const captionColors = colorFamiliesIn(captionOnly)
    if (hasStructuredPhoto && parsedPhoto?.color) {
      photoColors = colorFamiliesIn(parsedPhoto.color)
    } else if (photoBody) {
      photoColors = colorFamiliesIn(photoBody)
    }
    if (photoColors.some((family) => SATURATED_COLORS.has(family))) {
      photoColors = photoColors.filter((family) => !NEUTRAL_PRINT_COLORS.has(family))
    }
    pushUnique(colors, [...captionColors, ...photoColors])
    for (const { re } of COLOR_PATTERNS) text = stripAll(text, re).text
  }

  const photoPatterns = hasStructuredPhoto
    ? patternFamiliesOf([parsedPhoto?.pattern, parsedPhoto?.title].filter(Boolean).join(' '))
    : photoBody
      ? patternFamiliesOf(photoBody)
      : []

  const photo: PlannedPhoto | null =
    isPhoto && (photoColors.length > 0 || photoPatterns.length > 0 || matchNames.length > 0)
      ? {
          colors: photoColors,
          patterns: photoPatterns,
          ...(matchNames.length > 0 ? { matchNames } : {}),
        }
      : null

  const asksColors =
    !mixed && colors.length === 0 && COLOR_WORD_RE.test(captionOnly) && FACET_QUESTION_RE.test(captionOnly)
  const asksSizes =
    sizeSlugs.length === 0 && SIZE_WORD_RE.test(captionOnly) && FACET_QUESTION_RE.test(captionOnly)
  const asksBrowse = mixed || BROWSE_RE.test(captionOnly)
  const relationKind = relationKindOf(captionOnly, sizeSlugs.length > 0)

  return {
    quoteText: quoted,
    referential: quoted != null || REFERENCE_RE.test(captionOnly),
    relationKind,
    sameColor: SAME_COLOR_RE.test(captionOnly),
    sizeSlugs,
    colors,
    types,
    comforterExplicit,
    maxPrice,
    designs,
    pieces,
    photo,
    isPhoto,
    genericBedding: GENERIC_BEDDING_RE.test(captionOnly) || isPhoto,
    asksColors,
    asksSizes,
    asksBrowse,
    asksOrder: ORDER_RE.test(captionOnly) && !ORDER_STATUS_RE.test(captionOnly),
    followUp: FOLLOW_UP_RE.test(captionOnly),
    nonProduct:
      !isPhoto &&
      (GREETING_RE.test(captionOnly) ||
        THANKS_RE.test(captionOnly) ||
        POLICY_RE.test(captionOnly) ||
        HUMAN_RE.test(captionOnly)),
  }
}

function hasFilters(s: {
  sizeSlugs: string[]
  colors: string[]
  types: string[]
  designs: string[]
  maxPrice: number | null
  pieces: number | null
}): boolean {
  return (
    s.sizeSlugs.length > 0 ||
    s.colors.length > 0 ||
    s.types.length > 0 ||
    s.designs.length > 0 ||
    s.maxPrice != null ||
    s.pieces != null
  )
}

function productSignal(s: TurnSignals): boolean {
  return (
    hasFilters(s) || s.genericBedding || s.asksColors || s.asksSizes || s.asksBrowse
  )
}

function emptyPlan(intent: QueryIntent): PlannedQuery {
  return {
    intent,
    sizeSlugs: [],
    colors: [],
    types: [],
    comforterExplicit: false,
    maxPrice: null,
    designs: [],
    pieces: null,
    photo: null,
    relation: null,
    anchorRef: null,
  }
}

/**
 * The quote that names the product the customer means: this turn's quote,
 * else the newest earlier quote since the last reset (a browse question or
 * a new photo starts a new topic). Null when no quote is in play.
 */
function anchorRefFor(signals: TurnSignals[]): string | null {
  const last = signals.length - 1
  for (let i = last; i >= 0; i--) {
    const s = signals[i]
    if (s.quoteText) return s.quoteText
    if (i < last && (s.isPhoto || (s.asksBrowse && !hasFilters(s)))) return null
  }
  return null
}

/**
 * A relation needs a product to point at: a quote or a reference word on
 * this turn ("same", "this", "it"), or an anchor carried from an earlier
 * quote. "in king" alone never means "this product in king".
 */
function relationFor(last: TurnSignals, anchorRef: string | null): PlannedRelation | null {
  if (!last.relationKind || last.asksOrder || last.isPhoto) return null
  if (last.relationKind === 'other_size') {
    // "Do you have it in king?" with no quote and no earlier quote is a
    // plain follow-up: the search keeps the earlier colour and type.
    return last.referential && anchorRef != null ? { kind: 'other_size', keepColor: false } : null
  }
  if (!last.referential && anchorRef == null) return null
  if (last.relationKind === 'other_design') {
    return { kind: 'other_design', keepColor: last.sameColor }
  }
  return { kind: last.relationKind, keepColor: false }
}

/** Plan from the customer's recent turns, oldest first. */
export function planConversation(turns: string[], opts: PlanOptions = {}): PlannedQuery {
  const recent = turns
    .map((t) => (t ?? '').trim())
    .filter(Boolean)
    .slice(-MAX_TURNS)
  if (recent.length === 0) return emptyPlan('none')

  const signals = recent.map((t) => analyseTurn(t, opts))
  const anchorRef = anchorRefFor(signals)
  const relation = relationFor(signals[signals.length - 1], anchorRef)
  if (relation) {
    // "Same colour, different pattern" is not a colour list or a browse. The
    // anchor product drives the search, so those words do not set intents.
    const last = signals[signals.length - 1]
    signals[signals.length - 1] = { ...last, asksBrowse: false, asksColors: false, asksSizes: false }
  }
  const last = signals[signals.length - 1]

  // "ok" and "order" also match thanks/policy, so a buy phrase has to win
  // before that early return — otherwise "need to place order" is `none`.
  if (!relation && !last.asksOrder && !productSignal(last) && (last.nonProduct || !last.followUp)) {
    return emptyPlan('none')
  }
  if (
    !relation &&
    !last.asksOrder &&
    last.asksBrowse &&
    !hasFilters(last) &&
    !last.asksColors &&
    !last.asksSizes
  ) {
    return emptyPlan('browse')
  }

  const state = emptyPlan('search')
  for (let i = 0; i < signals.length; i++) {
    const s = signals[i]
    if (s.asksBrowse && !hasFilters(s)) {
      Object.assign(state, emptyPlan('search'))
      continue
    }
    // A new product photo starts a fresh product search; earlier size/pieces/
    // budget/colour/design filters do not leak onto the new photo.
    if (s.isPhoto) {
      Object.assign(state, emptyPlan('search'))
    }
    if (s.sizeSlugs.length > 0) state.sizeSlugs = s.sizeSlugs
    if (s.types.length > 0) {
      state.types = s.types
      state.comforterExplicit = s.comforterExplicit
      if (s.designs.length === 0) state.designs = []
    }
    if (s.designs.length > 0) state.designs = s.designs
    // A colour-list question keeps the earlier colour: the list itself ignores
    // it, and a follow-up like "do you have it in king?" still means that colour.
    if (s.colors.length > 0) state.colors = s.colors
    if (s.maxPrice != null) state.maxPrice = s.maxPrice
    if (s.pieces != null) state.pieces = s.pieces
    if (s.photo) state.photo = s.photo
    // A swipe-reply names the product ("Botanic Bloom … Need in lavender?").
    // The earlier photo must not keep the search on the photo path, which
    // skips the colour filter and never answers the colour they just asked for.
    if (parseQuotedText(recent[i])) state.photo = null
  }

  if (relation) {
    // The anchor supplies the type and colour the customer did not restate.
    // A swipe-reply names a new product, so its own attributes win. Without
    // a quote, "it" still means the product from the earlier turns, so the
    // earlier colour and type carry on. Earlier designs and photo attributes
    // never pull the search away from the anchor.
    const quoteOnTurn = last.quoteText != null
    state.designs = []
    state.photo = null
    state.sizeSlugs = last.sizeSlugs
    if (quoteOnTurn) {
      state.types = last.types
      state.comforterExplicit = last.comforterExplicit
    }
    state.colors = relation.kind === 'other_color' || quoteOnTurn ? last.colors : state.colors
    state.relation = relation
    state.anchorRef = anchorRef
    state.intent = 'search'
    return state
  }

  if (last.asksOrder) state.intent = 'order'
  else if (last.asksColors) state.intent = 'colors'
  else if (last.asksSizes) state.intent = 'sizes'
  else if (!hasFilters(state)) state.intent = 'browse'
  return state
}

/** Single-message convenience (newlines are treated as separate turns). */
export function planProductQuery(text: string, opts: PlanOptions = {}): PlannedQuery {
  return planConversation((text ?? '').split(/\n+/), opts)
}
