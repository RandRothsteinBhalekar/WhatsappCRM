import { normalizePermalink, type CatalogueItem } from '@/lib/woocommerce/catalogue'

/** Text sent when the only thing the reply said was the product list. */
export const PHOTO_INTRO_FALLBACK = 'Here are the product photos:'

/**
 * Caption under a product photo: the name, then size and price, then the
 * store link. WhatsApp shows the link as tappable under the picture, so the
 * customer does not depend on the text message above it.
 */
export function productImageCaption(item: CatalogueItem): string {
  const detail = [item.size, item.priceLabel].filter(Boolean).join(' — ')
  return [item.name, detail, item.permalink].filter(Boolean).join('\n')
}

const URL_RE = /https?:\/\/[^\s)\]"'<>]+/gi
const TRAILING_PUNCTUATION_RE = /[.,;:!?]+$/

function linkKey(url: string): string {
  return normalizePermalink(url.replace(TRAILING_PUNCTUATION_RE, ''))
}

/**
 * Remove the product lines for products that are about to be sent as photos,
 * so the photo caption (with its link) is the only place they appear. Other
 * products in the reply are left alone.
 *
 * Handles three shapes the model produces:
 * - a bullet line about an imaged product (dropped whole);
 * - inline bullets after an intro (`Intro • Name — url • Name — url`);
 * - a bare link in prose (the link and the separator before it are removed).
 *
 * If nothing meaningful is left, returns PHOTO_INTRO_FALLBACK.
 */
export function stripImagedProducts(text: string, items: readonly CatalogueItem[]): string {
  if (items.length === 0) return text

  const imaged = new Set(items.map((item) => normalizePermalink(item.permalink)))
  const isImaged = (url: string) => imaged.has(linkKey(url))
  const mentionsImaged = (segment: string) =>
    [...segment.matchAll(URL_RE)].some((match) => isImaged(match[0]))

  const kept: string[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (/^[-*•]\s/.test(trimmed) && mentionsImaged(trimmed)) continue
    if (line.includes('•')) {
      const [head, ...bullets] = line.split('•')
      const remaining = bullets
        .filter((segment) => !mentionsImaged(segment))
        .map((segment) => `• ${segment.trim()}`)
      kept.push([head.trim(), ...remaining].filter(Boolean).join(' '))
      continue
    }
    kept.push(line)
  }

  const out = kept
    .join('\n')
    .replace(/([ \t]*[—–\-:|,][ \t]*)?(https?:\/\/[^\s)\]"'<>]+)/gi, (match, _sep: string, url: string) =>
      isImaged(url) ? '' : match,
    )
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return /[\p{L}\p{N}]/u.test(out) ? out : PHOTO_INTRO_FALLBACK
}
