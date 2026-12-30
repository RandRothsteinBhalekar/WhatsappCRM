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
import {
  asksForHuman,
  endsPurchase,
  hasCheckoutTrouble,
  hasOrderRef,
  isComplaint as isSupportComplaint,
  isTracking,
} from '@/lib/ai/customer-intent'
import { detectOptOutIntent } from '@/lib/ai/opt-out'
import {
  asksRecommendation,
  asksTotal,
  detailTopicOf,
  extraBudget,
  extraBuyIntent,
  hesitates,
  isStoreQuestion,
  materialOf,
  mattressSizeOf,
  narrowsSearch,
  normalizeShopperText,
  ordinalOf,
  otherGoodsAsked,
  patternsOf,
  priceOrderOf,
  quantityOf,
  wantsMore,
  type DetailTopic,
  type MaterialWish,
  type PriceOrder,
} from './shopper-language'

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
  /** Customer asked to see pictures / designs / how a product looks. */
  wantsPhotos: boolean
  /** Customer asked about Rajai / Razai / Dohar (not stocked as those names online). */
  unsupportedProduct?: 'rajai' | 'dohar' | 'pillowcase' | null
  /** Order turns only: what the customer said about the product they want. */
  order?: PlannedOrder | null
  /** Lower end of "between 80 and 120". */
  minPrice?: number | null
  priceOrder?: PriceOrder | null
  material?: MaterialWish | null
  /** Pattern families the customer typed ("floral"). */
  patterns?: string[]
  /** The latest message asks about the products already shown. */
  detail?: DetailTopic | null
  /** The latest message is a bare follow-up ("pics please", "how much") on what was shown. */
  followUpOnly?: boolean
  /** The latest message picks one product from the list shown (0-based, -1 = last). */
  pick?: number | null
  /** The customer writes in Hinglish, so fixed lines should too. */
  hinglish?: boolean
  /** The latest message asks what the shown products cost together. */
  asksTotal?: boolean
  /** The latest message asks for a recommendation. */
  recommend?: boolean
  /** The latest message asks whether "it" comes in another size. */
  sameInOtherSize?: boolean
  /** Something a bedding store may not sell ("towels"). */
  otherGoods?: string | null
  /** Number of units on an order turn. */
  quantity?: number | null
  /** The latest message, in the customer's words. */
  latest?: string
  /** The customer wants to hear when a sold-out product is back. */
  notify?: boolean
  /** The size came from mattress measurements. */
  measured?: boolean
  /** Per recent turn: what it picked or whether it moved on. Used to track the chosen product. */
  trail?: TrailStep[]
}

export interface TrailStep {
  pick: number | null
  /** A product link the customer pasted on this turn. */
  link?: string
  /** This turn starts looking at other products. */
  movesOn: boolean
}

export interface PlannedOrder {
  /** The latest customer message, without any quote line. */
  text: string
  /** Swipe-reply quote on the latest message. */
  quote: string | null
  /** Designs named in the latest message or its quote. */
  designs: string[]
  /** Filters stated in the latest message itself. */
  sizeSlugs: string[]
  colors: string[]
  types: WantedType[]
  pieces: number | null
  /**
   * When this message names no design: the newest earlier message that did,
   * with any filters stated since.
   */
  earlier?: Omit<PlannedOrder, 'earlier'> | null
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
  /** Customer asked for pictures / to see designs. */
  wantsPhotos: boolean
  /** Match names from a quoted photo turn (swipe-reply to a photo). */
  quotedMatchNames: string[]
  /** Rajai / Dohar ask. */
  unsupportedProduct: 'rajai' | 'dohar' | 'pillowcase' | null
  /** Bare price ask (PP / rate) with no product yet. */
  priceAsk: boolean
  words: string
  minPrice: number | null
  priceOrder: PriceOrder | null
  material: MaterialWish | null
  patterns: string[]
  detail: DetailTopic | null
  pick: number | null
  more: boolean
  recommend: boolean
  otherGoods: string | null
  /** Complaint, tracking, checkout trouble or opt-out: never a product search. */
  support: boolean
  /** A pasted product link. */
  pastedLink: boolean
  measured: boolean
}

const MAX_TURNS = 10

/** Longest-first so "super king" wins over "king". */
const SIZE_PATTERNS: { re: RegExp; slug: string }[] = [
  { re: /\bsuper[\s-]?kings?\b|\bSK\b/gi, slug: 'super-king' },
  { re: /\bking[\s-]?singles?\b|\bKS\b/gi, slug: 'king-single' },
  { re: /\bkings?\b/gi, slug: 'king' },
  { re: /\bqueens?\b/gi, slug: 'queen' },
  { re: /\bdoubles?\b|\bdbl\b|\bdubble\b/gi, slug: 'double' },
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
  { re: /\bquilts?(?:\s+covers?|\s+cvrs?)?\b|\bcvr\b/gi, types: ['quilt_cover'] },
  { re: /\bcomforters?\b/gi, types: ['comforter'], comforter: true },
  {
    re: /\bbed[\s-]?sheets?\b|\bsheet\s+sets?\b|\b(?:fitted|flat)\s+sheets?\b|\bsheets?\b|\bchadar\b|\bchader\b/gi,
    types: ['sheet_set'],
  },
]

/** Words a customer uses for each family (catalogue shade words live in colors.ts). */
const CUSTOMER_COLOR_WORDS: Record<string, string[]> = {
  orange: ['orange', 'peach', 'terracotta', 'rust', 'coral', 'apricot', 'amber', 'marigold', 'tangerine'],
  pink: ['pink', 'blush', 'rose', 'magenta', 'fuchsia'],
  blue: ['blue', 'blu', 'navy', 'azure', 'indigo', 'cobalt'],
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
/** Hinglish / trailing "under": "80 ke under", "90 se kam", "100 tak". */
const PRICE_AFTER_RE =
  /\b(\d+(?:\.\d+)?)\s*(?:rs\.?|aud|dollars?|bucks?)?\s*(?:ke|ki|ka)?\s*(?:under|below|se\s+kam|tak)\b/gi
/** Mid-message size change: "king.. wait no queen" keeps only the size after the correction. */
const SIZE_CORRECTION_RE =
  /\b(?:wait\s*,?\s*no|no\s+wait|actually|i\s+mean(?:t)?|sorry(?:\s*,?\s*i\s+meant)?|instead(?:\s+of)?)\b/gi

const PIECES_RE =
  /\b(\d+)\s*-?\s*(?:piece|pc|pcs)\b|\b(three|four|five|six|seven|3|4|5|6|7)\s*-?\s*(?:piece|pc|pcs)\b/i
const PIECE_WORDS: Record<string, number> = {
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
}
/** A styled photo is not a size the customer asked for. */
const PHOTO_BLOCK_RE = /\[Photo looks like:([\s\S]*?)\]/gi
const PHOTO_TURN_MARKER_RE = /Customer sent a product photo|\[Photo looks like:/i
/**
 * System guidance lines the enricher adds. Never treat them as the
 * customer's words (they used to trip "sizes" / "design name" intents).
 */
const SYSTEM_HINT_RE = /\[System:[^\]]*\]/gi
/**
 * "shown on a double-sized bed" is how the photo was styled. "King Quilt
 * Cover" printed in a title is the product size and still counts.
 */
const BED_LOOK_RE =
  /\b(?:shown|styled|displayed|pictured|photographed)(?:\s+\w+){0,6}\s+on\s+(?:a\s+|an\s+)?(?:super[\s-]?kings?|king[\s-]?singles?|kings?|queens?|doubles?|singles?)[\s-]?sized?\s+beds?\b|\b(?:super[\s-]?kings?|king[\s-]?singles?|kings?|queens?|doubles?|singles?)[\s-]?sized\s+beds?\b/gi
const GENERIC_BEDDING_RE =
  /\bbedding\b|\bbed\s+linen\b|\blinens?\b|\bbeds?\b|\bcotton\b|\bmicrofib(?:er|re)\b|\bthread\s*count\b|\b\d{3}\s*tc\b|\b3d\b|\bsets?\b/i

const MIXED_RE = /\bmixed\s+colou?rs?\b|\bvariety\b/i
const BROWSE_RE =
  /\bcatalog(?:ue)?\b|\bwhat\s+(?:do\s+you|products?|items?|else|all)\b[^?]*\b(?:sell|have|offer|stock|carry|products?|items?)\b|\bwhat\s+products?\b|\bshow\s+me\s+(?:some|all|your|what|the)\b|\ball\s+(?:your\s+)?products?\b|\byour\s+(?:range|collection|products)\b|\bnew\s+arrivals?\b|\bbest[\s-]?sellers?\b|\bwhat\s+(?:do\s+)?you\s+(?:sell|have|offer)\b|\b(?:what|which|any|list|kind\s+of|type\s+of|difference)\s+(?:\w+\s+)?designs?\b/i
/** Relation wording: "same colour, different pattern" and friends. */
const REFERENCE_RE = /\b(?:same|this|that|these|those|it)\b/i
const SAME_COLOR_RE = /\bsame\s+(?:colou?rs?|shades?|tones?|rang)\b|\b(?:this|that|it)\s+(?:colou?r|shade|tone|rang)\b/i
/** "different / other products or patterns" — relation that excludes shown designs. */
const OTHER_DESIGN_RE =
  /\b(?:different|other|another|new|more)\s+(?:patterns?|designs?|prints?|styles?|motifs?|products?|options?)\b/i
/** Reject a busy print: "too busy", "something plainer", "simpler one". */
const PLAINER_RE =
  /\b(?:too\s+busy|less\s+busy|less\s+pattern(?:ed)?|plainer|simpler|(?:plain(?:er)?|simpler)\s+(?:one|print|design|pattern)|something\s+(?:plainer|simpler|plain))\b/i
const OTHER_COLOR_RE = /\b(?:different|other|another|new)\s+(?:colou?rs?|rang)\b/i
// "in similar pattern" names a pattern filter, not a similar-product search.
const SIMILAR_RE =
  /\bsimilar\b(?!\s+(?:patterns?|designs?|prints?|styles?|motifs?|colou?rs?|shades?))|\bsomething\s+like\b|(?<!\b(?:i|we|you|u|she|he|they|would|i'd|we'd|really|also|do|don't|dont|not|to)\s)\blike\s+(?:this|that|it)\b|\balike\b/i
const CHEAPER_RE =
  /\bcheaper\b|\bcheapest\b|\bless\s+expensive\b|\blower\s+(?:price|cost)\b|\bmore\s+affordable\b/i
const WANTS_PHOTOS_RE =
  /\b(?:pics?|photos?|pictures?|images?|photoes?)\b|\b(?:show|see|send|share|dikhao|dikha|bhejo|bhej)\b[^.!?]{0,40}\b(?:pics?|photos?|pictures?|images?|designs?|patterns?|how\s+it\s+looks?)\b|\b(?:show|see)\s+(?:me\s+)?(?:the\s+)?(?:designs?|patterns?)\b|\bdesigns?\s+images?\b/i
const RAJAI_RE = /\b(?:jaipuri\s+)?(?:rajai|razai)s?\b/i
const DOHAR_RE = /\bdohars?\b/i
/** Pillowcases are not a separate product. "Pillow covers" is the same ask. */
const PILLOW_ONLY_RE = /\bpillow\s*-?\s*(?:cases?|covers?|slips?)\b|\bpillowcases?\b|\bpillowcovers?\b/i
/**
 * "you're showing bedsheets, not quilt covers" and "don't show bedsheets"
 * name sheets only to reject them.
 */
const REJECT_SHEETS_RE =
  /\bshowing\s+(?:me\s+)?(?:only\s+)?(?:the\s+)?(?:bed[\s-]?sheets?|sheet\s+sets?|sheets?)\b|\b(?:don'?t|do not|stop|without|no|not)\b(?:\s+\w+){0,5}\s+(?:show(?:ing)?\s+)?(?:bed[\s-]?sheets?|sheet\s+sets?|sheets?)\b/i
/** Hinglish / short price asks. */
const PRICE_ASK_RE =
  /\b(?:pp|rate|price|prices|pricing|cost|costs|daam|kitne?\s+ka|kitne?\s+ki|kitne?\s+ke|kitna|price\s+batao|how\s+much)\b/i

function relationKindOf(source: string, hasSize: boolean): RelationKind | null {
  if (CHEAPER_RE.test(source)) return 'cheaper'
  if (SIMILAR_RE.test(source)) return 'similar'
  if (OTHER_DESIGN_RE.test(source) || PLAINER_RE.test(source)) return 'other_design'
  if (OTHER_COLOR_RE.test(source)) return 'other_color'
  if (hasSize) return 'other_size'
  return null
}

/** Sizes named in `text`, longest patterns first (same order as analyseTurn). */
function sizesIn(text: string): string[] {
  const found: string[] = []
  let rest = text
  for (const { re, slug } of SIZE_PATTERNS) {
    const next = stripAll(rest, re)
    if (next.matched) pushUnique(found, [slug])
    rest = next.text
  }
  return found
}

/**
 * When the customer corrects mid-message ("king.. wait no queen"), keep only
 * the size(s) after the last correction cue. Null when there is no cue or
 * nothing after it names a size.
 */
function sizesAfterCorrection(caption: string): string[] | null {
  SIZE_CORRECTION_RE.lastIndex = 0
  let cut = -1
  for (const match of caption.matchAll(SIZE_CORRECTION_RE)) {
    if (match.index != null) cut = match.index + match[0].length
  }
  if (cut < 0) return null
  const after = sizesIn(caption.slice(cut))
  return after.length > 0 ? after : null
}

const COLOR_WORD_RE = /\bcolou?rs?\b|\bshades?\b|\brang\b/i
const SIZE_WORD_RE = /\bsizes?\b|\bsze\b/i
const FACET_QUESTION_RE =
  /\b(?:what|which|other|different|available|more|any|all|list|options?|have|got|come|comes|hai|only|just|one|else|another|how\s+many|kitne|kaun|kon|aur)\b/i

const GREETING_RE = /^\s*(?:hi+|hello|hey+|hiya|good\s+(?:morning|afternoon|evening|day)|namaste|nameste|yo|g'?day)\b/i
const THANKS_RE =
  /\b(?:thanks?|thank\s*you|thx|ty|cheers|appreciate|great|perfect|awesome|ok(?:ay)?|cool|bye|goodbye|noted)\b/i
const POLICY_RE =
  /\b(?:return|returns|refund|exchange|shipping|ship|deliver(?:y|ies)?|track(?:ing)?|order|payment|pay|afterpay|warranty|policy|address|hours|open|location|contact|email|phone|cod|cash\s+on\s+delivery|gift[\s-]?wrap\w*|(?:gift|birthday)\s+(?:note|card|message)|invoice)\b/i
const COMPLAINT_RE =
  /\b(?:torn|damaged|defect(?:ive)?|broken|wrong\s+item|faded|thread\s+coming|complaint|arrived\s+torn)\b/i
/** Opinions about the shop are feedback to answer, not a request to browse "your products". */
const NEGATIVE_FEEDBACK_RE =
  /\b(?:rubbish|over[\s-]?priced|terrible|horrible|awful|worst|scam|useless|garbage|trash|pathetic|rip[\s-]?off|waste\s+of\s+money|(?:poor|bad|cheap)\s+quality|disappoint(?:ed|ing)|bekar|bakwas|ghatiya)\b/i
/** "where is my order" / "track my order" — support, not a new purchase. */
const ORDER_STATUS_RE =
  /\b(?:where(?:'s|\s+is)|where\s+are|track(?:ing)?|status|cancel(?:led|ed)?|refund)\b[^.?!]{0,48}\border\b|\border\s+(?:status|tracking|number|update)\b|\b(?:track|cancel|refund)\s+(?:my\s+)?order\b/i
/** Buying the item already discussed. "check out the range" is browsing, not checkout. */
const ORDER_RE =
  /\b(?:plac(?:e|ing)(?:\s+(?:an|the))?\s+order|(?:need|want|like|ready)\s+to\s+(?:place\s+)?(?:an\s+|the\s+)?order|(?:i(?:['’]d| would)\s+like|i(?:['’]ll| will))\s+(?:to\s+)?(?:place\s+(?:an|the)\s+)?order|(?:buy|purchase)\s+(?:(?:only|just)\s+)?(?:this|it|the|that|these|those|both|now|one)\b|i(?:['’]ll| will)\s+(?:just\s+|only\s+)?take\s+(?:only\s+|just\s+)?(?:it|this|that|the)(?:\s+one)?|check\s*-?\s*out\b(?!\s+(?:the|your|these|those|our|some)))/i
/** "I want to buy Blossom Drift", "I'd like to purchase", "how can I buy". */
const BUY_INTENT_RE =
  /\b(?:(?:want|wanna|need|like|ready|going|planning|wish|keen)\s+(?:to\s+)?(?:just\s+|only\s+)?|(?:i|we)(?:['’]ll|\s+will)\s+(?:just\s+|only\s+)?|(?:how|where)\s+(?:do|can|to|should)\s+(?:(?:i|we)\s+)?)(?:buy|purchase)\b(?!\s+(?:later|next|some\s*time|another\s+time))|\b(?:buy|purchase)\s+(?:only|just)\b|\b(?:kharid(?:na|ni|ne)?|khareed(?:na|ni|ne)?|buy\s+kar(?:na|ni|ne|unga|ungi))\b|\b(?:ye|yeh|yah|wo|woh|is|isi|isko|ise)\s*(?:wala|wali|wale|vala|vali)?\s+(?:le\s*(?:lunga|lungi|loonga|loongi|leta|leti|lenge)|lena\s+hai|leni\s+hai)\b/i
/** "I don't want to buy this" / "before I buy" is not an order. */
const NOT_BUYING_RE =
  /\b(?:don['’]?t|do\s+not|dont|won['’]?t|will\s+not|not|never|no\s+longer|can['’]?t|cannot)\s+(?:\w+\s+){0,3}?(?:buy|purchase|order|take)\b|\bbefore\s+(?:i|we)\s+(?:buy|purchase|order)\b|\b(?:buy|purchase|order|take|get)\b[^.?!]{0,20}\b(?:later|tonight|tomorrow|next\s+(?:week|month|time)|another\s+time|some\s*time|eventually)\b|\bthink\s+(?:about|over)\b|\b(?:nahi|nahin|nhi|mat)\s+(?:buy|kharid|khareed|le)/i
/** A bare "buy" / "purchase" counts as an order when the same message names a design. */
const BUY_VERB_RE = /\b(?:buy|purchase)\b/i
const FOLLOW_UP_RE =
  /\b(?:links?|url|price|prices|cost|how\s+much|cheaper|cheapest|expensive|available|availability|stock|send|show|more|other|another|options?|that\s+one|this\s+one|it|them|those|these|which\s+one|recommend|suggest|similar|any|pp|rate|kitne|kitna|daam)\b/i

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

function parsePieces(source: string): number | null {
  const m = source.match(PIECES_RE)
  if (!m) return null
  if (m[1] && Number.isFinite(Number(m[1]))) return Number(m[1])
  const word = (m[2] ?? '').toLowerCase()
  if (word in PIECE_WORDS) return PIECE_WORDS[word]
  const asNum = Number(word)
  return Number.isFinite(asNum) ? asNum : null
}

function analyseTurn(raw: string, opts: PlanOptions): TurnSignals {
  // Match / system lines name products or give planner instructions; strip
  // them before intent detection. Quote lines are stripped for photo
  // detection so a swipe-reply to a photo is not itself a new photo turn.
  const withoutSystem = raw.replace(SYSTEM_HINT_RE, ' ')
  const quoted = parseQuotedText(withoutSystem)
  const quotedMatchNames = quoted ? parseMatchNames(quoted) : []
  const matchNames = parseMatchNames(withoutSystem)
  // Photo detection ignores the quote — otherwise "What pattern is this?"
  // swipe-replying a photo looks like a new empty photo search.
  const bodyForPhoto = stripQuoteLines(withoutSystem)
  const isPhoto = PHOTO_TURN_MARKER_RE.test(bodyForPhoto)
  // Match lines name catalogue products; they must not read as the customer's words.
  const normalized = normalizeShopperText(
    stripQuoteLines(stripMatchLines(` ${withoutSystem.replace(/[\u2010-\u2014]/g, '-')} `)),
  )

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

  let captionOnly = normalized.replace(PHOTO_BLOCK_RE, ' ').replace(SYSTEM_HINT_RE, ' ')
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
  const takePrice = (re: RegExp) => {
    re.lastIndex = 0
    for (const match of captionOnly.matchAll(re)) {
      const n = Number(match[1])
      if (Number.isFinite(n)) maxPrice = maxPrice == null ? n : Math.min(maxPrice, n)
    }
    text = stripAll(text, re).text
  }
  takePrice(PRICE_RE)
  takePrice(PRICE_AFTER_RE)
  let minPrice: number | null = null
  const budget = extraBudget(captionOnly)
  if (budget) {
    minPrice = budget.min
    if (maxPrice == null || budget.min != null) maxPrice = budget.max
  }

  // "5-piece" inside the vision line is a guess, same as a guessed bed size.
  // A count the customer typed in the caption still counts.
  const pieces = parsePieces(captionOnly)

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
  const measured = !isPhoto && sizeSlugs.length === 0 ? mattressSizeOf(captionOnly) : null
  if (measured) sizeSlugs.push(measured)
  // "king.. wait no queen" matched both sizes; keep only what they settled on.
  const correctedSizes = sizesAfterCorrection(captionOnly)
  if (correctedSizes) {
    sizeSlugs.length = 0
    pushUnique(sizeSlugs, correctedSizes)
  }

  const types: WantedType[] = []
  let comforterExplicit = false
  // Guessed `Type:` from a fabric close-up is unreliable (the same photo can
  // read as "fitted sheet" or "quilt cover set"). Only caption + printed Title
  // can set a hard type filter, same as size and piece count above.
  // "don't show bedsheets" / "you're showing bedsheets not quilt covers" must not
  // become a bedsheet search. The sheet words are what they are rejecting.
  const rejectSheets = REJECT_SHEETS_RE.test(captionOnly)
  const stripSheets = (value: string) => value.replace(/\b(?:bed[\s-]?sheets?|sheet\s+sets?|sheets?)\b/gi, ' ')
  const typeSourceBase = hasStructuredPhoto ? captionAndTitle : text
  const typeSource = rejectSheets ? stripSheets(typeSourceBase) : typeSourceBase
  if (rejectSheets) text = stripSheets(text)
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

  const words = captionOnly.replace(/Customer sent a product photo\.?\s*(?:Caption:\s*)?/gi, ' ').trim()
  const support =
    isSupportComplaint(words) ||
    isTracking(words) ||
    hasCheckoutTrouble(words) ||
    detectOptOutIntent(words) === 'opt_out'
  const rawDetail = isPhoto || measured ? null : detailTopicOf(words)
  // "I'm looking for soft sheets" is a search, not a question about one product.
  const detail =
    rawDetail && (rawDetail === 'comfort' || rawDetail === 'material' || rawDetail === 'contents') && /\b(?:looking\s+for|searching\s+for|show\s+me|need\s+(?:a|some)|want\s+(?:a|some))\b/i.test(words) && !/\b(?:it|this|that)\b/i.test(words)
      ? null
      : rawDetail
  const aboutShown =
    detail != null && (designs.length > 0 || /\b(?:it|this|that|these|those|they)\b/i.test(words))
  const asksColors =
    !mixed && colors.length === 0 && COLOR_WORD_RE.test(captionOnly) && FACET_QUESTION_RE.test(captionOnly)
  const asksSizes =
    sizeSlugs.length === 0 && SIZE_WORD_RE.test(captionOnly) && FACET_QUESTION_RE.test(captionOnly)
  const more = !isPhoto && wantsMore(words)
  const patterns = isPhoto ? [] : patternsOf(words)
  const pick = isPhoto ? null : ordinalOf(words)
  const pricePick = pick != null && pick < -1
  const priceOrder = isPhoto || maxPrice != null || pricePick ? null : priceOrderOf(words)
  const material = isPhoto || (designs.length > 0 && /\?|^\s*(?:is|are)\b/i.test(words)) ? null : materialOf(words)
  const recommend = !isPhoto && asksRecommendation(words)
  const asksBrowse = (mixed || BROWSE_RE.test(captionOnly)) && !more && patterns.length === 0
  const relationKind = pricePick ? null : more ? 'other_design' : relationKindOf(captionOnly, sizeSlugs.length > 0)
  // The stored line "Customer sent a product photo" is not the customer
  // asking to be shown pictures. Only their caption counts.
  const wantsPhotos = WANTS_PHOTOS_RE.test(
    captionOnly.replace(/Customer sent a product photo\.?\s*(?:Caption:\s*)?/gi, ' '),
  )
  const pillowOnly =
    PILLOW_ONLY_RE.test(captionOnly) &&
    detail !== 'contents' &&
    !support &&
    !types.includes('quilt_cover') &&
    !types.includes('sheet_set') &&
    !comforterExplicit
  const unsupportedProduct: 'rajai' | 'dohar' | 'pillowcase' | null = pillowOnly
    ? 'pillowcase'
    : RAJAI_RE.test(captionOnly)
      ? 'rajai'
      : DOHAR_RE.test(captionOnly)
        ? 'dohar'
        : null

  // A bare "PP" / "rate" / "kitne ka" with no product filters is a follow-up.
  const priceAsk = PRICE_ASK_RE.test(captionOnly)
  const isComplaint = support || COMPLAINT_RE.test(captionOnly) || NEGATIVE_FEEDBACK_RE.test(captionOnly)
  const storeQuestion = isStoreQuestion(words)
  const pastedLink = /https?:\/\/\S+\/product\//i.test(words)
  const otherGoods =
    !isPhoto && types.length === 0 && designs.length === 0 && detail !== 'contents' && detail !== 'fit'
      ? otherGoodsAsked(words)
      : null

  return {
    words,
    minPrice: isComplaint ? null : minPrice,
    priceOrder: isComplaint ? null : priceOrder,
    material: isComplaint || aboutShown ? null : material,
    patterns: isComplaint ? [] : patterns,
    detail: isComplaint ? null : detail,
    pick: isComplaint ? null : pick,
    more: !isComplaint && more,
    recommend: !isComplaint && recommend,
    otherGoods: isComplaint ? null : otherGoods,
    support,
    pastedLink: !isComplaint && pastedLink,
    measured: !isComplaint && measured != null,
    quoteText: quoted,
    referential: quoted != null || REFERENCE_RE.test(captionOnly) || quotedMatchNames.length > 0,
    relationKind: support ? null : relationKind,
    sameColor: SAME_COLOR_RE.test(captionOnly),
    sizeSlugs: isComplaint ? [] : sizeSlugs,
    colors: isComplaint ? [] : colors,
    types: isComplaint ? [] : types,
    comforterExplicit: isComplaint ? false : comforterExplicit,
    maxPrice: isComplaint ? null : maxPrice,
    designs: isComplaint ? [] : designs,
    pieces: isComplaint ? null : pieces,
    photo: support ? null : photo,
    isPhoto: support ? false : isPhoto,
    genericBedding:
      !isComplaint &&
      (GENERIC_BEDDING_RE.test(captionOnly) || isPhoto || pastedLink || patterns.length > 0 || material != null),
    asksColors: isComplaint ? false : asksColors,
    asksSizes: isComplaint ? false : asksSizes,
    asksBrowse: isComplaint ? false : asksBrowse,
    asksOrder:
      !support &&
      (ORDER_RE.test(captionOnly) ||
        BUY_INTENT_RE.test(captionOnly) ||
        extraBuyIntent(words) ||
        (designs.length > 0 && BUY_VERB_RE.test(captionOnly))) &&
      !ORDER_STATUS_RE.test(captionOnly) &&
      !NOT_BUYING_RE.test(captionOnly) &&
      !endsPurchase(words),
    followUp:
      !isComplaint &&
      (FOLLOW_UP_RE.test(captionOnly) || priceAsk || wantsPhotos || priceOrder != null || recommend),
    // "ok whats the price of these" is a price follow-up, not a thank-you.
    nonProduct:
      support ||
      (!isPhoto &&
        (((GREETING_RE.test(captionOnly) || THANKS_RE.test(captionOnly)) &&
          !priceAsk &&
          !wantsPhotos &&
          priceOrder == null &&
          !recommend) ||
          POLICY_RE.test(captionOnly) ||
          storeQuestion ||
          endsPurchase(words) ||
          hesitates(words) ||
          asksForHuman(words) ||
          isComplaint)),
    wantsPhotos: isComplaint ? false : wantsPhotos,
    quotedMatchNames,
    unsupportedProduct,
    priceAsk,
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
    wantsPhotos: false,
    unsupportedProduct: null,
  }
}

/**
 * The quote that names the product the customer means: this turn's quote,
 * else the newest earlier quote since the last reset (a browse question or
 * a new photo starts a new topic). When the quote is a photo turn, prefer
 * the closest catalogue match name from that photo.
 */
function anchorRefFor(signals: TurnSignals[]): string | null {
  const last = signals.length - 1
  for (let i = last; i >= 0; i--) {
    const s = signals[i]
    if (s.quotedMatchNames.length > 0) return s.quotedMatchNames[0]
    if (s.quoteText) return s.quoteText
    if (i < last && (s.isPhoto || (s.asksBrowse && !hasFilters(s)))) return null
  }
  return null
}

/**
 * A relation needs a product to point at: a quote or a reference word on
 * this turn ("same", "this", "it"), or an anchor carried from an earlier
 * quote. "in king" alone never means "this product in king".
 *
 * "different products / patterns" with no quote still becomes other_design
 * so browse can exclude already-shown designs (retrieval uses shownUrls).
 */
function relationFor(last: TurnSignals, anchorRef: string | null): PlannedRelation | null {
  if (!last.relationKind || last.asksOrder || last.isPhoto) return null
  if (last.relationKind === 'other_size') {
    // "Do you have it in king?" with no quote and no earlier quote is a
    // plain follow-up: the search keeps the earlier colour and type.
    return last.referential && anchorRef != null ? { kind: 'other_size', keepColor: false } : null
  }
  if (last.relationKind === 'other_design') {
    // Allow without an anchor — retrieval excludes already-shown designs.
    if (!last.referential && anchorRef == null) {
      return { kind: 'other_design', keepColor: last.sameColor }
    }
    return { kind: 'other_design', keepColor: last.sameColor }
  }
  if (!last.referential && anchorRef == null) return null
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
  const last = signals[signals.length - 1]
  const earlier = signals.slice(0, -1)

  // A photo or a bare number right after a complaint belongs to that complaint.
  const openIssue = earlier.slice(-3).some((s) => s.support)
  const issueFollowUp =
    openIssue &&
    ((last.isPhoto && !/\b(?:do\s+you\s+have|have\s+you\s+got|available|price|how\s+much|buy)\b/i.test(last.words)) ||
      hasOrderRef(last.words, true) ||
      (!hasFilters(last) && !last.more && !last.asksBrowse && !last.asksOrder && !last.genericBedding))
  if (last.support || issueFollowUp) return { ...emptyPlan('none'), latest: last.words }

  // "actually make it the last one" straight after choosing what to buy.
  const previous = earlier[earlier.length - 1]
  if (
    previous?.asksOrder &&
    !last.asksOrder &&
    !last.nonProduct &&
    !last.detail &&
    !last.relationKind &&
    (last.pick != null || (last.designs.length > 0 && /\b(?:instead|actually|rather|make\s+it|change|switch)\b/i.test(last.words)))
  ) {
    last.asksOrder = true
  }
  // "I want to buy a bedsheet" opens a search; nothing has been chosen yet.
  const shopping = earlier.some((s) => productSignal(s) || s.pick != null)
  if (
    last.asksOrder &&
    !shopping &&
    !last.quoteText &&
    !last.pastedLink &&
    last.designs.length === 0 &&
    last.pick == null &&
    (last.types.length > 0 || last.sizeSlugs.length > 0 || last.colors.length > 0) &&
    !/\b(?:this|that|it|these|those|order|checkout|check\s*out)\b/i.test(last.words)
  ) {
    last.asksOrder = false
  }

  // "What comes in a 7 piece set?" or "how do I wash these?" opening the chat.
  const openingDetail =
    !shopping &&
    last.detail != null &&
    !last.asksOrder &&
    !last.unsupportedProduct &&
    !last.pastedLink &&
    !last.wantsPhotos &&
    !last.recommend &&
    !last.priceOrder &&
    last.colors.length === 0 &&
    last.maxPrice == null &&
    !POLICY_RE.test(last.words) &&
    !isStoreQuestion(last.words) &&
    (last.detail === 'care' || last.detail === 'fit' || last.detail === 'contents' || last.detail === 'material')
  const plan = planSignals(recent, signals, opts)
  if (openingDetail && !plan.detail) {
    plan.detail = last.detail
    if (plan.intent === 'none' || plan.intent === 'browse') plan.intent = 'search'
  }
  if (last.measured) plan.measured = true
  const active = plan.intent !== 'none'
  plan.latest = last.words
  plan.trail = signals.map((s) => ({
    pick: s.pick,
    ...(s.pastedLink ? { link: s.words.match(/https?:\/\/\S+/i)?.[0] } : {}),
    movesOn:
      s.pick == null &&
      !s.detail &&
      !s.asksOrder &&
      !s.pastedLink &&
      (s.isPhoto || s.asksBrowse || s.more || s.relationKind != null || s.priceOrder != null ||
        s.designs.length > 0 || s.colors.length > 0 || s.types.length > 0 || s.maxPrice != null ||
        s.pieces != null || s.sizeSlugs.length > 0 || s.patterns.length > 0),
  }))
  if (last.otherGoods) {
    return { ...emptyPlan('none'), latest: last.words, otherGoods: last.otherGoods }
  }
  if (shopping && !last.asksOrder && !last.pastedLink && last.designs.length === 0 && asksTotal(last.words)) {
    plan.asksTotal = true
    plan.intent = 'search'
    plan.followUpOnly = true
    plan.relation = null
    return plan
  }
  if (active) {
    if (last.pick != null) plan.pick = last.pick
    if (last.recommend) plan.recommend = true
    if (last.asksOrder) {
      const quantity = quantityOf(last.words)
      if (quantity) plan.quantity = quantity
    }
  }
  return plan
}

function planSignals(recent: string[], signals: TurnSignals[], opts: PlanOptions): PlannedQuery {
  const anchorRef = anchorRefFor(signals)
  const lastSignal = signals[signals.length - 1]
  const hasContext = signals.length > 1
  const ownFilters =
    lastSignal.sizeSlugs.length > 0 ||
    lastSignal.colors.length > 0 ||
    lastSignal.maxPrice != null ||
    lastSignal.pieces != null
  // "will the fitted sheet fit?", "is it cotton?": about what is on screen.
  const asksDetail =
    hasContext &&
    lastSignal.detail != null &&
    !lastSignal.asksOrder &&
    !lastSignal.relationKind &&
    !ownFilters &&
    !lastSignal.recommend &&
    !lastSignal.priceOrder &&
    !lastSignal.wantsPhotos &&
    !lastSignal.unsupportedProduct &&
    !(lastSignal.nonProduct && (POLICY_RE.test(lastSignal.words) || isStoreQuestion(lastSignal.words))) &&
    !(lastSignal.detail === 'general' && (lastSignal.asksSizes || lastSignal.asksColors))
  const picks = hasContext && lastSignal.pick != null && !lastSignal.asksOrder
  if (asksDetail || picks) {
    Object.assign(lastSignal, {
      nonProduct: false,
      followUp: true,
      asksSizes: false,
      asksColors: false,
      asksBrowse: false,
      relationKind: null,
      types: [],
      comforterExplicit: false,
    })
  }
  // A swipe-reply to a matched photo that does not ask for a new colour or
  // another design means that colourway. "In queen" is a size of it, not a
  // relation that widens to every colour of the design.
  const locksMatchedColorway =
    lastSignal.quotedMatchNames.length > 0 &&
    lastSignal.colors.length === 0 &&
    !lastSignal.asksOrder &&
    lastSignal.relationKind !== 'other_design' &&
    lastSignal.relationKind !== 'other_color' &&
    lastSignal.relationKind !== 'similar' &&
    lastSignal.relationKind !== 'cheaper'
  const relation = locksMatchedColorway ? null : relationFor(lastSignal, anchorRef)
  if (relation) {
    // "Same colour, different pattern" is not a colour list or a browse. The
    // anchor product drives the search, so those words do not set intents.
    const last = signals[signals.length - 1]
    signals[signals.length - 1] = { ...last, asksBrowse: false, asksColors: false, asksSizes: false }
  }
  const last = signals[signals.length - 1]

  // "ok" and "order" also match thanks/policy, so a buy phrase has to win
  // before that early return — otherwise "need to place order" is `none`.
  // A swipe-reply that names a photo match ("What pattern is this?") is a
  // product ask even when the caption alone looks like idle chat.
  if (
    !relation &&
    !last.asksOrder &&
    !last.unsupportedProduct &&
    last.quotedMatchNames.length === 0 &&
    !productSignal(last) &&
    (last.nonProduct || !last.followUp)
  ) {
    const none = emptyPlan('none')
    none.wantsPhotos = last.wantsPhotos
    none.unsupportedProduct = last.unsupportedProduct
    return none
  }
  if (
    !relation &&
    !last.asksOrder &&
    last.asksBrowse &&
    !hasFilters(last) &&
    !last.asksColors &&
    !last.asksSizes
  ) {
    const browse = emptyPlan('browse')
    browse.wantsPhotos = last.wantsPhotos
    browse.unsupportedProduct = last.unsupportedProduct
    return browse
  }

  const state = emptyPlan('search')
  for (let i = 0; i < signals.length; i++) {
    const s = signals[i]
    if (s.asksBrowse && !hasFilters(s)) {
      Object.assign(state, emptyPlan('search'), { minPrice: null, priceOrder: null, material: null, patterns: [] })
      continue
    }
    // A new product photo starts a fresh product search; earlier size/pieces/
    // budget/colour/design filters do not leak onto the new photo.
    if (s.isPhoto) {
      Object.assign(state, emptyPlan('search'), { minPrice: null, priceOrder: null, material: null, patterns: [] })
    }
    if (s.sizeSlugs.length > 0) state.sizeSlugs = s.sizeSlugs
    // "will the fitted sheet fit?" earlier in the chat did not start a new search.
    const earlierDetail = i > 0 && i < signals.length - 1 && s.detail != null && !s.asksOrder && s.designs.length === 0 && s.sizeSlugs.length === 0 && s.colors.length === 0 && s.pieces == null
    if (earlierDetail) continue
    if (s.types.length > 0) {
      state.types = s.types
      state.comforterExplicit = s.comforterExplicit
      if (s.designs.length === 0) state.designs = []
    }
    if (s.designs.length > 0) state.designs = s.designs
    // A colour-list question keeps the earlier colour: the list itself ignores
    // it, and a follow-up like "do you have it in king?" still means that colour.
    if (s.colors.length > 0) state.colors = s.colors
    if (s.maxPrice != null) {
      state.maxPrice = s.maxPrice
      if (s.minPrice != null || state.minPrice != null) state.minPrice = s.minPrice
      if (state.priceOrder) state.priceOrder = null
    }
    if (s.priceOrder) state.priceOrder = s.priceOrder
    if (s.material) state.material = s.material
    if (s.patterns.length > 0) state.patterns = s.patterns
    if (s.pieces != null) state.pieces = s.pieces
    if (s.photo) state.photo = s.photo
    // A swipe-reply names the product ("Botanic Bloom … Need in lavender?").
    // The earlier photo must not keep the search on the photo path, which
    // skips the colour filter and never answers the colour they just asked for.
    if (parseQuotedText(recent[i])) state.photo = null
  }

  state.wantsPhotos = last.wantsPhotos
  state.unsupportedProduct = last.unsupportedProduct

  // The match line already chose the colourway. A vision word such as
  // "teal" must not filter that product out of its own family.
  if (locksMatchedColorway) {
    state.anchorRef = last.quotedMatchNames[0]
    state.designs = []
    state.colors = []
    state.photo = null
    state.intent = 'search'
    return state
  }

  // Swipe-reply to a photo with a closest match: identify that product
  // (design name from the match) when the customer asks what it is.
  if (!relation && last.quotedMatchNames.length > 0 && state.designs.length === 0) {
    for (const name of last.quotedMatchNames) {
      for (const design of opts.designs ?? []) {
        if (design.trim().split(/\s+/).length < 2) continue
        if (name.toLowerCase().includes(design.toLowerCase())) {
          pushUnique(state.designs, [design])
        }
      }
    }
    if (state.designs.length === 0) {
      // Fall back to the full match name as a soft anchor for retrieval facts.
      state.anchorRef = last.quotedMatchNames[0]
    }
  }

  if (relation) {
    // The anchor supplies the type and colour the customer did not restate.
    // A swipe-reply names a new product, so its own attributes win. Without
    // a quote, "it" still means the product from the earlier turns, so the
    // earlier colour and type carry on. Earlier designs and photo attributes
    // never pull the search away from the anchor.
    const quoteOnTurn = last.quoteText != null || last.quotedMatchNames.length > 0
    state.designs = []
    state.photo = null
    state.sizeSlugs = last.sizeSlugs.length > 0 ? last.sizeSlugs : state.sizeSlugs
    if (quoteOnTurn) {
      state.types = last.types
      state.comforterExplicit = last.comforterExplicit
    }
    state.colors = relation.kind === 'other_color' || quoteOnTurn ? last.colors : state.colors
    // "more" after "floral in queen" keeps the preferences already given.
    if (last.more && !quoteOnTurn) relation.keepColor = state.colors.length > 0
    else if (state.patterns && last.patterns.length === 0 && relation.kind !== 'other_size') delete state.patterns
    state.relation = relation
    state.anchorRef = anchorRef
    state.intent = 'search'
    return state
  }

  if (last.asksOrder) {
    state.intent = 'order'
    state.wantsPhotos = false
    const choiceAt = (i: number): Omit<PlannedOrder, 'earlier'> => {
      const s = signals[i]
      return {
        text: stripQuoteLines(stripMatchLines(recent[i])).trim(),
        quote: s.quotedMatchNames[0] ?? s.quoteText,
        designs: s.designs,
        sizeSlugs: s.sizeSlugs,
        colors: s.colors,
        types: s.types,
        pieces: s.pieces,
      }
    }
    const order: PlannedOrder = { ...choiceAt(signals.length - 1), earlier: null }
    if (last.designs.length === 0 && state.designs.length > 0) {
      for (let i = signals.length - 2; i >= 0; i--) {
        if (!signals[i].designs.some((d) => state.designs.includes(d))) continue
        const earlier = choiceAt(i)
        for (const later of signals.slice(i + 1)) {
          if (later.sizeSlugs.length > 0) earlier.sizeSlugs = later.sizeSlugs
          if (later.colors.length > 0) {
            earlier.colors = later.colors
            earlier.text = ''
            earlier.quote = null
          }
          if (later.pieces != null) earlier.pieces = later.pieces
        }
        order.earlier = earlier
        break
      }
    }
    state.order = order
  } else if (asksDetail || picks) {
    state.intent = 'search'
    if (asksDetail && last.detail) state.detail = last.detail
    state.followUpOnly = last.designs.length === 0
  } else if (last.asksColors) state.intent = 'colors'
  else if (last.asksSizes) {
    state.intent = 'sizes'
    // An earlier size is what they are moving away from. Keeping it would
    // make the photo size guard drop every other size the reply shows.
    state.sizeSlugs = []
    // "Different size?" swiped on a product asks about that product's sizes.
    // An older quote only counts when no design was named since.
    const quoteOnTurn = last.quoteText != null || last.quotedMatchNames.length > 0
    if (anchorRef != null && (quoteOnTurn || state.designs.length === 0)) {
      state.anchorRef = anchorRef
      if (quoteOnTurn) state.designs = []
    }
  } else if (last.priceAsk && !hasFilters(state) && !last.asksBrowse) {
    // Bare "PP" / "rate" with no product in context — ask what they mean.
    state.intent = 'none'
    if (hasContext) state.followUpOnly = true
  } else if (!hasFilters(state) && !last.unsupportedProduct) {
    state.intent = state.priceOrder || state.material || state.patterns?.length || last.pastedLink ? 'search' : 'browse'
  }
  if (!last.asksOrder && !last.asksColors && !last.asksSizes && hasContext) {
    const statesOwn =
      hasFilters(last) || last.patterns.length > 0 || last.material != null || last.isPhoto || last.asksBrowse
    if (!statesOwn && !last.priceOrder && !last.pastedLink && !narrowsSearch(last.words)) state.followUpOnly = true
    if (
      last.referential &&
      last.sizeSlugs.length > 0 &&
      last.designs.length === 0 &&
      last.colors.length === 0 &&
      last.types.length === 0 &&
      /\b(?:same|this|that|it|these)\b/i.test(last.words)
    ) {
      state.sameInOtherSize = true
    }
  }
  return state
}

/** Single-message convenience (newlines are treated as separate turns). */
export function planProductQuery(text: string, opts: PlanOptions = {}): PlannedQuery {
  return planConversation((text ?? '').split(/\n+/), opts)
}
