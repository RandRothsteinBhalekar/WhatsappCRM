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
  PHOTO_INTRO_FALLBACK,
  PHOTOS_ALREADY_SENT,
  buildPhotoIntro,
  isThinPhotoIntro,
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
const EMPTY_PARENS_RE = /\(\s*\)/g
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
    .map((line) => {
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
      if (
        withoutLeadin !== trimmed &&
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
    // Name — size — $price (with or without a link) belongs in the caption.
    if (PRODUCT_LINE_RE.test(t)) return false
    if (/\b\d+-piece\b/i.test(t) && /\$\s?\d/.test(t)) return false
    return true
  })
  return lines.join('\n').trim()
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
  >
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
}

/**
 * Parse markers, strip imaged-product prose, WhatsApp-format the text,
 * and decide which product photos to send.
 */
export function finalizeOutbound(args: FinalizeArgs): FinalizedReply {
  const waitlist = parseMarkers(args.text, WAITLIST_SENTINEL_RE)
  const imagesParsed = parseMarkers(waitlist.text, IMAGE_SENTINEL_RE)

  let text = imagesParsed.text
  if (!text && waitlist.ids.length > 0) {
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
  for (const id of imagesParsed.ids) {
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

  // Never re-send a photo already delivered in this chat.
  imagedItems = imagedItems.filter(
    (i) => !sentPhotos.has(normalizePermalink(i.permalink)),
  )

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

  // Wanted photos but every candidate was already sent.
  if (wantsPhotos && imagedItems.length === 0 && sentPhotos.size > 0) {
    return {
      text: PHOTOS_ALREADY_SENT,
      images: [],
      waitlistIds: waitlist.ids,
    }
  }

  if (imagedItems.length > 0) {
    text = stripImagedProducts(text, imagedItems)
    // Also strip non-imaged product lines on photo turns (match-only / photo lists).
    text = introOnlyText(text)
    text = cleanPhotoIntro(text)
    if (isThinPhotoIntro(text)) {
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
  text = cleanPhotoIntro(text)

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
  if (!text && waitlist.ids.length > 0) {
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
    waitlistIds: waitlist.ids,
  }
}
