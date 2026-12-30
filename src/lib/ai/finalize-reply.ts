/**
 * Turn a composed model reply into the exact text + photos WhatsApp gets.
 * Shared by auto-reply, the playground and live journey tests so all three
 * see the same customer-facing output.
 */
import { normalizePermalink, type CatalogueItem } from '@/lib/woocommerce/catalogue'
import {
  IMAGE_SENTINEL_RE,
  MAX_IMAGE_PRODUCTS,
  WAITLIST_SENTINEL_RE,
} from './defaults'
import {
  PHOTOS_ALREADY_SENT,
  buildPhotoIntro,
  isThinPhotoIntro,
  photoMatchText,
  productImageCaption,
  stripImagedProducts,
} from './product-images'
import type { ProductRetrieval } from '@/lib/woocommerce/retrieve-products'

export interface FinalizedImage {
  item: CatalogueItem
  imageUrl: string
  caption: string
}

export interface FinalizedReply {
  text: string
  images: FinalizedImage[]
  waitlistIds: number[]
}

const PLACEHOLDER_RE =
  /\[(?:PRODUCT|QUEEN|KING|DOUBLE|SINGLE|SUPER[\s-]?KING|RAJAI|DOHAR|MATCHING|NEW\s+SIZE|LINK|URL|CATALOGUE|CHECKOUT)[^\]]*\]/gi
const LEFTOVER_SENTINEL_RE = /\[\[[^\]]*\]\]/g
const MD_BOLD_RE = /\*\*([^*]+)\*\*/g
const MD_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gi
const MD_HEADING_RE = /^#{1,6}\s+/gm
/** Trailing "here" / "below" / ":" left after a stripped product link. */
const DANGLING_LEADIN_RE =
  /\b(?:here|below|there)\s*[:.]?\s*$/i
/** A whole reply that only points at photos: "Here", "Here they are:". */
const BARE_LEADIN_RE = /^(?:here|there|below)\b[^.!?\n]{0,20}[:.!]?$/i
const EMPTY_PARENS_RE = /\(\s*\)/g
/** "I've added you to the waitlist" / "we'll notify you when it's back". */
const WAITLIST_CLAIM_SOURCE =
  String.raw`(?:,\s*|\s+)?(?:\b(?:but|and|so)\s+)?\b(?:i|we)(?:['’]ve|\s+have)\s+(?:added|put|signed)\s+you\b[^.!?\n]*` +
  String.raw`|(?:,\s*|\s+)?(?:\b(?:and|so)\s+)?\b(?:i|we)(?:['’]ll|\s+will)\s+(?:notify|let\s+you\s+know|message\s+you|inform\s+you)\b[^.!?\n]*?\b(?:back|restock\w*|available|in\s+stock)\b[^.!?\n]*`
const WAITLIST_CLAIM_RE = new RegExp(WAITLIST_CLAIM_SOURCE, 'i')
const WAITLIST_OFFER_RE = /\b(?:let\s+you\s+know|notify\s+you)\b/i
export const WAITLIST_OFFER = "Would you like me to let you know when it's back in stock?"

/** Replace an unasked-for waitlist signup claim with an offer. */
function withoutWaitlistClaim(text: string): string {
  if (!WAITLIST_CLAIM_RE.test(text)) return text
  let out = text
    .replace(new RegExp(WAITLIST_CLAIM_SOURCE, 'gi'), '')
    .replace(/[^\S\n]+([!.,?])/g, '$1')
    .replace(/^[\s!.,]+/, '')
    .trim()
  if (!/\p{L}/u.test(out)) out = ''
  if (WAITLIST_OFFER_RE.test(out)) return out
  return [out, WAITLIST_OFFER].filter(Boolean).join('\n')
}
const PRODUCT_LINE_RE =
  /(?:https?:\/\/\S+|\$\s?\d|\b(?:queen|king|double|single|super[\s-]?king)\b.*\$)/i

function parseMarkers(
  raw: string,
  re: RegExp,
): { text: string; ids: number[] } {
  const ids: number[] = []
  const text = raw
    .replace(re, (_m, id: string) => {
      const n = Number(id)
      if (Number.isFinite(n) && n > 0) ids.push(n)
      return ''
    })
    // Collapse spaces/tabs on a line — never join across newlines.
    .replace(/[^\S\n]{2,}/g, ' ')
    .replace(/[^\S\n]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { text, ids: [...new Set(ids)] }
}

/** Convert common Markdown to WhatsApp-friendly plain text. */
export function toWhatsAppText(text: string): string {
  return text
    .replace(MD_BOLD_RE, '*$1*')
    .replace(MD_LINK_RE, '$1: $2')
    .replace(MD_HEADING_RE, '')
    .replace(PLACEHOLDER_RE, '')
    .replace(LEFTOVER_SENTINEL_RE, '')
    .replace(EMPTY_PARENS_RE, '')
    .replace(/[^\S\n]{2,}/g, ' ')
    .replace(/[^\S\n]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Clean the text that sits above product photos: drop empty brackets, a
 * dangling "here"/"below"/":" after a stripped link, and caption-only lines.
 */
export function cleanPhotoIntro(text: string): string {
  let out = text
    .replace(EMPTY_PARENS_RE, '')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/[^\S\n]{2,}/g, ' ')
    .replace(/[^\S\n]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  // Drop a trailing "here" / "below" / ":" that lost its link.
  out = out
    .split('\n')
    .map((line, index, lines) => {
      const trimmed = line.trim()
      if (DANGLING_LEADIN_RE.test(trimmed) && !/https?:\/\//i.test(trimmed)) {
        return trimmed
          .replace(DANGLING_LEADIN_RE, '')
          .replace(/[:.\s]+$/, '')
          .trim()
      }
      // "Sure! 😊 You can explore our other designs here" → keep the Sure! intro
      // when the rest of the line is only the dangling lead-in.
      const withoutLeadin = trimmed.replace(DANGLING_LEADIN_RE, '').replace(/[:.\s]+$/, '').trim()
      const leadIn = /:\s*$/.test(trimmed) && index === lines.length - 1 && /\b(?:explore|see|view|check|browse|find)\b/i.test(trimmed)
      if (
        leadIn &&
        !/https?:\/\//i.test(trimmed) &&
        /\b(?:designs?|products?|options?|patterns?|colours?|colors?|photos?|pictures?|images?)\b/i.test(
          trimmed,
        )
      ) {
        // Keep a short greeting/ack at the start if present.
        const ack = trimmed.match(
          /^(Sure[!.,]?|Here(?:\s+you\s+go)?[!.,]?|Of course[!.,]?|Absolutely[!.,]?|Okay[!.,]?|Ok[!.,]?)\s*(?:\p{Extended_Pictographic}\uFE0F?\s*)?/iu,
        )
        if (ack) return ack[0].trim()
        return withoutLeadin
      }
      return line
    })
    .filter((line) => line.trim().length > 0)
    .join('\n')
    .trim()

  return out
}

/** Drop lines that still look like product listings once photos are attached. */
function introOnlyText(text: string): string {
  const lines = text.split('\n').filter((line) => {
    const t = line.trim()
    if (!t) return false
    if (/^[-*•]\s/.test(t)) return false
    if (/^https?:\/\//i.test(t)) return false
    // "Nothing under $60, they start at $79" is the answer, not a listing.
    if (!/https?:\/\//i.test(t) && !/\b\d+[\s-]?piece\b/i.test(t) && EXPLAINS_RE.test(t)) return true
    // Name — size — $price (with or without a link) belongs in the caption.
    if (PRODUCT_LINE_RE.test(t)) return false
    if (/\b\d+-piece\b/i.test(t) && /\$\s?\d/.test(t)) return false
    return true
  })
  // The answer was in a dropped price line; a lone closing question is no intro.
  const kept = lines.join('\n').trim()
  const dropped = text.split('\n').some((l) => l.trim() && !lines.includes(l))
  if (dropped && /^[^.!?\n]*\?[\s\p{Extended_Pictographic}\uFE0F]*$/u.test(kept) && /\b(?:kaun|konsa|kaunsa|in\s?me|inme|aapko|kya)\b/i.test(kept)) return ''
  if (dropped && /^(?:would|do|shall|can|which|what|are|want|any)\b[^.!]*\?[\s\p{Extended_Pictographic}\uFE0F]*$/iu.test(kept)) return ''
  return kept.replace(/:[ \t]*\n(?=\S)/g, '.\n')
}

const EXPLAINS_RE = /\b(?:sorry|unfortunately|don['’]?t have|do not have|nothing|no\s+\w+|start(?:s|ing)?\s+(?:at|from)|range|under|below|budget|confirm)\b/i

/** Tidy a text-only reply without cutting its sentences. */
function cleanTextReply(text: string): string {
  return text
    .replace(/[ \t]*\bhere(?:['’]s|\s+is)\s+(?:how\s+it\s+looks|(?:a|the)\s+(?:photo|picture|image)(?:\s+of\s+it)?)\s*:[ \t]*/i, '')
    .replace(/[ \t]+([.,;:!?])(?=\s|$)/g, '$1')
    .replace(/\s*:\s*$/, (m) => (text.trim().length > m.length ? '.' : m))
    .replace(/\bhere\s*$/i, 'here.')
    .trim()
}

function normalizeDesign(item: CatalogueItem): string {
  return (item.design || item.name).trim().toLowerCase()
}

function sizeAllowed(
  item: CatalogueItem,
  sizeSlugs: readonly string[],
  comforterExplicit: boolean,
): boolean {
  if (sizeSlugs.length === 0) return true
  if (comforterExplicit && item.type === 'comforter') return true
  return item.sizeSlug != null && sizeSlugs.includes(item.sizeSlug)
}

function dedupeItems(items: CatalogueItem[]): CatalogueItem[] {
  const seenId = new Set<number>()
  const seenUrl = new Set<string>()
  const out: CatalogueItem[] = []
  for (const item of items) {
    if (seenId.has(item.id)) continue
    const url = normalizePermalink(item.permalink)
    if (seenUrl.has(url)) continue
    seenId.add(item.id)
    seenUrl.add(url)
    out.push(item)
  }
  return out
}

/**
 * When the customer asked for photos and the model forgot [[IMAGE:id]],
 * attach up to `limit` retrieved rows that have images and were not already shown.
 */
function autoAttachImages(
  items: readonly CatalogueItem[],
  alreadyImaged: ReadonlySet<number>,
  excludePermalinks: ReadonlySet<string>,
  limit: number,
  preferDistinctDesigns: boolean,
): CatalogueItem[] {
  const out: CatalogueItem[] = []
  const seenDesigns = new Set<string>()
  for (const item of items) {
    if (out.length >= limit) break
    if (!item.imageUrl) continue
    if (alreadyImaged.has(item.id)) continue
    if (excludePermalinks.has(normalizePermalink(item.permalink))) continue
    if (preferDistinctDesigns) {
      const d = normalizeDesign(item)
      if (seenDesigns.has(d)) continue
      seenDesigns.add(d)
    }
    out.push(item)
  }
  return out
}

export interface FinalizeArgs {
  /** Raw composed text (may contain [[IMAGE:id]] / [[WAITLIST:id]]). */
  text: string
  retrieval: Pick<
    ProductRetrieval,
    'items' | 'plan' | 'headline' | 'photoMatchIds'
  > & Partial<Pick<ProductRetrieval, 'notice' | 'focused'>>
  /** Product permalinks already sent earlier in this conversation (text or photo). */
  shownUrls?: readonly string[]
  /** Permalinks already sent as WhatsApp image captions in this chat. */
  sentPhotoUrls?: readonly string[]
  /**
   * Force photo attach when the planner (or caller) knows the customer
   * asked to see products. When unset, inferred from plan.wantsPhotos.
   */
  wantsPhotos?: boolean
  /** Previous bot text — used to vary a repeated intro. */
  previousBotText?: string | null
  /**
   * Whether the customer asked to hear when a sold-out item is back. false
   * drops WAITLIST markers and turns "I've added you" into an offer;
   * undefined leaves the reply as the model wrote it.
   */
  waitlistConsent?: boolean
}

/**
 * Parse markers, strip imaged-product prose, WhatsApp-format the text,
 * and decide which product photos to send.
 */
export function finalizeOutbound(args: FinalizeArgs): FinalizedReply {
  const waitlist = parseMarkers(args.text, WAITLIST_SENTINEL_RE)
  const imagesParsed = parseMarkers(waitlist.text, IMAGE_SENTINEL_RE)

  let text = imagesParsed.text
  let waitlistIds = waitlist.ids
  if (args.waitlistConsent === false) {
    waitlistIds = []
    text = withoutWaitlistClaim(text)
  } else if (args.waitlistConsent && waitlistIds.length === 0 && WAITLIST_CLAIM_RE.test(text)) {
    // The model promised to notify but forgot the marker; keep the promise
    // when there is exactly one sold-out product it can mean.
    const soldOut = args.retrieval.items.filter((i) => !i.inStock)
    if (soldOut.length > 0) waitlistIds = [soldOut[0].id]
  }
  if (!text && waitlistIds.length > 0) {
    text = "Thanks! We'll notify you when that item is back in stock. 😊"
  }

  const plan = args.retrieval.plan
  const byId = new Map(args.retrieval.items.map((i) => [i.id, i]))
  const photoMatchIds = args.retrieval.photoMatchIds ?? []
  const isPhotoMatchTurn = Boolean(plan.photo) && photoMatchIds.length > 0
  const isOtherDesign = plan.relation?.kind === 'other_design'
  const wantsPhotos =
    args.wantsPhotos ??
    (Boolean(plan.wantsPhotos) || isOtherDesign || isPhotoMatchTurn)

  const sentPhotos = new Set((args.sentPhotoUrls ?? []).map(normalizePermalink))
  const sizeSlugs = plan.sizeSlugs ?? []

  let imagedItems: CatalogueItem[] = []
  // Photos would replace the answer to a question about one product.
  const keepAnswer = (!!args.retrieval.focused || !!plan.recommend || (plan.sizeSlugs?.length ?? 0) > 1) && !wantsPhotos
  for (const id of keepAnswer ? [] : imagesParsed.ids) {
    const item = byId.get(id)
    if (item?.imageUrl) imagedItems.push(item)
  }

  // Customer-photo turn: only the closest catalogue match(es).
  if (isPhotoMatchTurn) {
    const matches = photoMatchIds
      .map((id) => byId.get(id))
      .filter((i): i is CatalogueItem => Boolean(i?.imageUrl))
    imagedItems = matches.length > 0 ? matches : imagedItems.filter((i) => photoMatchIds.includes(i.id))
    if (imagedItems.length === 0) imagedItems = matches
  }

  // Size guard: never send a Super King photo for a King ask.
  imagedItems = imagedItems.filter((i) =>
    sizeAllowed(i, sizeSlugs, Boolean(plan.comforterExplicit)),
  )

  imagedItems = dedupeItems(imagedItems)

  // A new customer photo is a reason to show the matched product again.
  // "Pics please" still must not repeat a photo already in the chat.
  const resentPicks = isPhotoMatchTurn
    ? []
    : imagedItems.filter((i) => sentPhotos.has(normalizePermalink(i.permalink)))
  if (!isPhotoMatchTurn) {
    imagedItems = imagedItems.filter(
      (i) => !sentPhotos.has(normalizePermalink(i.permalink)),
    )
  }

  const eligiblePool = args.retrieval.items.filter((i) =>
    sizeAllowed(i, sizeSlugs, Boolean(plan.comforterExplicit)),
  )

  if (isPhotoMatchTurn && imagedItems.length === 0) {
    imagedItems = autoAttachImages(
      photoMatchIds.map((id) => byId.get(id)).filter((i): i is CatalogueItem => Boolean(i)),
      new Set(),
      sentPhotos,
      MAX_IMAGE_PRODUCTS,
      false,
    )
  }

  if (wantsPhotos && imagedItems.length === 0 && !isPhotoMatchTurn) {
    imagedItems.push(
      ...autoAttachImages(
        eligiblePool,
        new Set(),
        sentPhotos,
        MAX_IMAGE_PRODUCTS,
        isOtherDesign || Boolean(plan.wantsPhotos),
      ),
    )
    // "pics please" after a text list: allow photos of products that were
    // only linked in text (not yet sent as images).
    if (imagedItems.length === 0) {
      imagedItems.push(
        ...autoAttachImages(
          eligiblePool,
          new Set(),
          new Set(),
          MAX_IMAGE_PRODUCTS,
          false,
        ).filter((i) => !sentPhotos.has(normalizePermalink(i.permalink))),
      )
    }
  }

  // Other-design / photo-request: top up to 3 distinct designs.
  if (
    !isPhotoMatchTurn &&
    wantsPhotos &&
    imagedItems.length > 0 &&
    imagedItems.length < MAX_IMAGE_PRODUCTS &&
    (isOtherDesign || plan.wantsPhotos)
  ) {
    const have = new Set(imagedItems.map((i) => i.id))
    const haveDesigns = new Set(imagedItems.map(normalizeDesign))
    const exclude = new Set([
      ...sentPhotos,
      ...imagedItems.map((i) => normalizePermalink(i.permalink)),
    ])
    for (const item of eligiblePool) {
      if (imagedItems.length >= MAX_IMAGE_PRODUCTS) break
      if (!item.imageUrl || have.has(item.id)) continue
      if (exclude.has(normalizePermalink(item.permalink))) continue
      const d = normalizeDesign(item)
      if (haveDesigns.has(d)) continue
      have.add(item.id)
      haveDesigns.add(d)
      imagedItems.push(item)
    }
  }

  imagedItems = dedupeItems(imagedItems).slice(0, MAX_IMAGE_PRODUCTS)

  const sizeKnown = sizeSlugs.length > 0
  // The match has no image. Name it with its price and link anyway.
  if (isPhotoMatchTurn && imagedItems.length === 0) {
    const named = photoMatchIds
      .map((id) => byId.get(id))
      .filter((i): i is CatalogueItem => Boolean(i))
    if (named.length > 0) text = photoMatchText(named[0], sizeKnown)
  }

  // Wanted photos but every candidate was already sent. A customer photo
  // is about the new picture, not whatever was sent earlier in the chat.
  if (wantsPhotos && imagedItems.length === 0 && sentPhotos.size > 0 && !plan.photo && eligiblePool.length > 0) {
    return {
      text: args.retrieval.focused
        ? `${PHOTOS_ALREADY_SENT}\n\n${eligiblePool.slice(0, MAX_IMAGE_PRODUCTS).map((i) => `• ${productImageCaption(i).split('\n').join(' — ')}`).join('\n')}`
        : PHOTOS_ALREADY_SENT,
      images: [],
      waitlistIds,
    }
  }

  if (imagedItems.length > 0) {
    const listed = /https?:\/\//.test(text)
    text = stripImagedProducts(text, imagedItems)
    if (listed && /^[^.!?\n]*\?[\s\p{Extended_Pictographic}\uFE0F]*$/u.test(text) && /^(?:would|do|shall|which|what|want|any)\b|\b(?:kaun|konsa|kaunsa|in\s?me|aapko)\b/i.test(text)) text = ''
    // Also strip non-imaged product lines on photo turns (match-only / photo lists).
    text = introOnlyText(text)
    text = cleanPhotoIntro(text)
    const notice = args.retrieval.notice
    if (notice && !isPhotoMatchTurn && !/\b(?:sorry|unfortunately|don['’]?t|do not|no|nothing|not|nahi|all our)\b/i.test(text)) {
      text = /:\s*$/.test(notice) ? notice : `${notice} Here are the closest options:`
    } else if (isThinPhotoIntro(text)) {
      text = buildPhotoIntro({
        plan,
        headline: args.retrieval.headline,
        images: imagedItems,
        photoMatch: isPhotoMatchTurn,
      })
    }
    if (
      args.previousBotText &&
      text.trim().toLowerCase() === args.previousBotText.trim().toLowerCase()
    ) {
      text = buildPhotoIntro({
        plan,
        headline: args.retrieval.headline,
        images: imagedItems,
        photoMatch: isPhotoMatchTurn,
      })
      if (text.trim().toLowerCase() === args.previousBotText.trim().toLowerCase()) {
        text = `${text.replace(/:+\s*$/, '')} — take a look:`
      }
    }
  }

  text = toWhatsAppText(text)
  if (imagedItems.length > 0) text = cleanPhotoIntro(text)
  else if (resentPicks.length === 0) text = cleanTextReply(text)

  if (imagedItems.length > 0 && isThinPhotoIntro(text)) {
    text = buildPhotoIntro({
      plan,
      headline: args.retrieval.headline,
      images: imagedItems,
      photoMatch: isPhotoMatchTurn,
    })
  }
  if (!text && imagedItems.length > 0) {
    text = buildPhotoIntro({
      plan,
      headline: args.retrieval.headline,
      images: imagedItems,
      photoMatch: isPhotoMatchTurn,
    })
  }
  // The sentence names the product in the photo. A model line that names
  // a different design is discarded.
  if (isPhotoMatchTurn && imagedItems.length > 0) {
    text = buildPhotoIntro({
      plan,
      headline: args.retrieval.headline,
      images: imagedItems,
      photoMatch: true,
    })
  }
  // Every photo the model picked was already sent, so none go out. An intro
  // written for those photos ("Here", "In King:") would arrive alone; list
  // the products as text instead.
  if (imagedItems.length === 0 && resentPicks.length > 0) {
    const lines = dedupeItems(resentPicks)
      .slice(0, MAX_IMAGE_PRODUCTS)
      .map((i) => `• ${productImageCaption(i).split('\n').join(' — ')}`)
      .join('\n')
    if (isThinPhotoIntro(text) || BARE_LEADIN_RE.test(text)) {
      text = `Here they are again:\n${lines}`
    } else if (/:\s*$/.test(text)) {
      text = `${text}\n${lines}`
    }
  }
  if (!text && waitlistIds.length > 0) {
    text = "Thanks! We'll notify you when that item is back in stock. 😊"
  }

  const images: FinalizedImage[] = imagedItems
    .filter((item) => !!item.imageUrl)
    .slice(0, MAX_IMAGE_PRODUCTS)
    .map((item) => ({
      item,
      imageUrl: item.imageUrl as string,
      caption: productImageCaption(item),
    }))

  return {
    text,
    images,
    waitlistIds,
  }
}
