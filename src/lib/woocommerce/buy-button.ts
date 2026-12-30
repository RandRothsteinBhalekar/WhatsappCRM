import type { CatalogueItem } from './catalogue'
import { normalizePermalink } from './catalogue'
import { buildOrderReply, checkoutUrlFor, type ProductRetrieval } from './retrieve-products'
import type { InteractiveCtaUrlPayload } from '@/lib/whatsapp/interactive'

export const BUY_NOW_LABEL = 'Buy now'

export interface BuyNowTarget {
  item: CatalogueItem
  checkoutUrl: string
}

/** In-stock product + checkout URL, or null when a Buy button cannot be built. */
export function buyNowTargetFor(item: CatalogueItem | null | undefined): BuyNowTarget | null {
  if (!item || !item.inStock) return null
  const checkoutUrl = checkoutUrlFor(item)
  if (!checkoutUrl) return null
  return { item, checkoutUrl }
}

export function buyNowPayload(target: BuyNowTarget, body?: string): InteractiveCtaUrlPayload {
  return {
    kind: 'cta_url',
    body: body?.trim() || `Tap Buy now to checkout ${target.item.name}.`,
    display_text: BUY_NOW_LABEL,
    url: target.checkoutUrl,
  }
}

/**
 * One in-stock product on an order turn — the customer can check out
 * that item. Several remaining matches wait until they pick one.
 */
export function orderBuyTarget(
  retrieval: ProductRetrieval,
  outboundText?: string,
): BuyNowTarget | null {
  if (retrieval.plan.intent !== 'order') return null
  const inStock = retrieval.items.filter((item) => item.inStock)
  if (inStock.length === 1) return buyNowTargetFor(inStock[0])
  if (!outboundText) return null
  const linked = inStock.filter((item) => hasCheckoutUrl(outboundText, item))
  if (linked.length !== 1) return null
  return buyNowTargetFor(linked[0])
}

/** Whole-id match, so add-to-cart=37 does not match add-to-cart=3778. */
function hasCheckoutUrl(text: string, item: CatalogueItem): boolean {
  const url = checkoutUrlFor(item)
  if (!url) return false
  let at = text.indexOf(url)
  while (at >= 0) {
    if (!/\d/.test(text.charAt(at + url.length))) return true
    at = text.indexOf(url, at + 1)
  }
  return false
}

/** WhatsApp's limit for the text above a button. */
const BUTTON_BODY_MAX = 1024
const ANY_URL_RE = /https?:\/\/[^\s<>()[\]"']+/gi
const BUTTON_MENTION_RE = /buy\s*now|button/i
const ASKS_DETAILS_RE =
  /\b(?:confirm|share|send|provide|give|tell|need|what(?:'s|\s+is))\b[^.!?\n]{0,40}\b(?:full name|your name|address)\b/i
const TAP_LINE = `Tap ${BUY_NOW_LABEL} to check out securely on our website.`

const TAP_LINE_HINGLISH = `Securely checkout karne ke liye ${BUY_NOW_LABEL} par tap karein.`

function defaultButtonBody(item: CatalogueItem, hinglish = false): string {
  if (hinglish) return `Bahut acchi choice! 😊 ${item.name}${item.priceLabel ? ` ${item.priceLabel} ka hai` : ' ready hai'}. ${TAP_LINE_HINGLISH}`
  const price = item.priceLabel ? ` is ${item.priceLabel}` : ' is ready for you'
  return `Great choice! 😊 The ${item.name}${price}. ${TAP_LINE}`
}

/** The single message sent for a one-product order. */
export interface BuyButtonReply {
  target: BuyNowTarget
  /** Text shown above the button, with no URL in it. */
  body: string
  /** Text with the checkout link, sent only if the button cannot be. */
  fallbackText: string
}

/**
 * Turn an order reply into one message with a Buy now button. The model's
 * wording is kept when it was written for the button; otherwise a fixed
 * line is used, so no half-removed link sentence reaches the customer.
 */
export function buyButtonReply(target: BuyNowTarget, text: string, hinglish = false): BuyButtonReply {
  const { item, checkoutUrl } = target
  const kept = text
    .replace(/\[\[[^\]]*\]\]/g, '')
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      // Drop lines that only carry a link, including the appended list line.
      if (!/https?:\/\//i.test(t)) return true
      return !(t.startsWith('•') || t.replace(ANY_URL_RE, '').replace(/[\s.:\-—–]/g, '') === '')
    })
    .join('\n')
    .replace(/\*\*([^*]+)\*\*/g, '*$1*')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const usable =
    kept.length > 0 &&
    kept.length <= BUTTON_BODY_MAX - TAP_LINE.length - 1 &&
    !/https?:\/\//i.test(kept) &&
    !ASKS_DETAILS_RE.test(kept)
  let body = defaultButtonBody(item, hinglish)
  if (usable) {
    const named = kept.toLowerCase().includes((item.design || item.name).toLowerCase())
    const priced = !item.priceLabel || kept.includes('$')
    const parts = [kept]
    if (!named || !priced) parts.push(`${item.name}${item.priceLabel ? ` — ${item.priceLabel}` : ''}`)
    if (!BUTTON_MENTION_RE.test(kept)) parts.push(hinglish ? TAP_LINE_HINGLISH : TAP_LINE)
    const joined = parts.join('\n\n')
    if (joined.length <= BUTTON_BODY_MAX) body = joined
  }
  const fallbackText = hasCheckoutUrl(text, item) && !BUTTON_MENTION_RE.test(text)
    ? text
    : buildOrderReply([item]) || checkoutUrl
  return { target, body, fallbackText }
}

/** How a sent button message reads in the history given to the model. */
export function buttonContextText(body: string, label: string, url: string): string {
  return `${body.trim()}\n[${label} button: ${url}]`
}

function textShowsItem(text: string, item: CatalogueItem): boolean {
  if (!text) return false
  if (item.permalink && text.includes(item.permalink)) return true
  if (hasCheckoutUrl(text, item)) return true
  const normalized = normalizePermalink(item.permalink)
  return text.toLowerCase().includes(normalized)
}

/**
 * The in-stock product the bot just showed (link, checkout URL, or photo).
 * Used to queue a next-day follow-up. Sold-out rows are ignored.
 */
export function shownFollowupTarget(
  retrieval: ProductRetrieval,
  outboundText: string,
  imageItems: CatalogueItem[] = [],
): BuyNowTarget | null {
  const imaged = new Set(imageItems.map((item) => item.id))
  const shown = retrieval.items.filter(
    (item) => item.inStock && (imaged.has(item.id) || textShowsItem(outboundText, item)),
  )
  if (shown.length === 0) return null
  const order = orderBuyTarget(retrieval, outboundText)
  if (order && shown.some((item) => item.id === order.item.id)) return order
  // Several products shown: follow up on the one the reply led with.
  const position = (item: CatalogueItem): number => {
    const lower = outboundText.toLowerCase()
    const hits = [normalizePermalink(item.permalink), checkoutUrlFor(item)?.toLowerCase() ?? '']
      .map((needle) => (needle ? lower.indexOf(needle) : -1))
      .filter((at) => at >= 0)
    return hits.length > 0 ? Math.min(...hits) : Number.MAX_SAFE_INTEGER
  }
  const first = [...shown].sort((a, b) => position(a) - position(b))[0]
  return buyNowTargetFor(first)
}
