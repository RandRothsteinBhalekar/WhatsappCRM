import type { CatalogueItem } from './catalogue'
import { normalizePermalink } from './catalogue'
import { checkoutUrlFor, type ProductRetrieval } from './retrieve-products'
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
  const linked = inStock.filter((item) => {
    const url = checkoutUrlFor(item)
    return !!url && outboundText.includes(url)
  })
  if (linked.length !== 1) return null
  return buyNowTargetFor(linked[0])
}

function textShowsItem(text: string, item: CatalogueItem): boolean {
  if (!text) return false
  if (item.permalink && text.includes(item.permalink)) return true
  const checkout = checkoutUrlFor(item)
  if (checkout && text.includes(checkout)) return true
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
  const order = orderBuyTarget(retrieval)
  if (order && shown.some((item) => item.id === order.item.id)) return order
  return buyNowTargetFor(shown[0])
}
