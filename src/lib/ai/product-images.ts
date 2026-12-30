import { normalizePermalink, type CatalogueItem } from '@/lib/woocommerce/catalogue'
import type { PlannedQuery } from '@/lib/woocommerce/query-planner'

/** Text sent when the only thing the reply said was the product list. */
export const PHOTO_INTRO_FALLBACK = 'Here are the product photos:'

/** When every candidate photo was already sent earlier in the chat. */
export const PHOTOS_ALREADY_SENT =
  'Those are the photos above. Would you like to see other designs?'

/**
 * Caption under a product photo: the name, then size and price, then the
 * store link. WhatsApp shows the link as tappable under the picture, so the
 * customer does not depend on the text message above it.
 */
export function productImageCaption(item: CatalogueItem): string {
  const detail = [item.size, item.priceLabel, item.inStock ? null : 'Out of stock']
    .filter(Boolean)
    .join(' — ')
  return [item.name, detail, item.permalink].filter(Boolean).join('\n')
}

const BARE_ACK_RE =
  /^(Sure|Okay|Ok|Here(?:\s+you\s+go)?|Of course|Absolutely|Yes)[!.,]?\s*(?:\p{Extended_Pictographic}\uFE0F?\s*)*$/iu

/** True when the intro is empty, the generic fallback, or a bare acknowledgement. */
export function isThinPhotoIntro(text: string): boolean {
  const t = text.trim()
  if (!t) return true
  if (t === PHOTO_INTRO_FALLBACK) return true
  return BARE_ACK_RE.test(t)
}

export interface PhotoIntroArgs {
  plan: Pick<PlannedQuery, 'relation' | 'photo' | 'sizeSlugs' | 'wantsPhotos' | 'hinglish'>
  headline?: string
  images: readonly CatalogueItem[]
  /** True when this turn is showing the closest catalogue match to a customer photo. */
  photoMatch?: boolean
}

/**
 * One descriptive line above product photos — never a bare "Sure".
 */
export function buildPhotoIntro(args: PhotoIntroArgs): string {
  const { plan, images, photoMatch } = args
  const n = images.length
  if (n === 0) return PHOTO_INTRO_FALLBACK

  if (photoMatch) {
    const name = images[0]?.name || 'this design'
    const sizeKnown = (plan.sizeSlugs?.length ?? 0) > 0
    return sizeKnown
      ? `This looks like our ${name}.`
      : `This looks like our ${name}. Which size do you need?`
  }

  if (plan.photo) {
    const name = images[0]?.design || images[0]?.name || 'this design'
    return `This looks like our ${name}. Would you like to see similar designs?`
  }

  if (plan.hinglish) {
    const size = sizeLabel(plan.sizeSlugs)
    const more = plan.relation?.kind === 'other_design' ? 'aur ' : ''
    return `Yeh ${n === 1 ? 'raha' : 'rahe'} ${size ? `${size} size ${n === 1 ? 'ka' : 'ke'} ` : ''}${more}${n === 1 ? 'design' : 'options'}:`
  }

  if (plan.relation?.kind === 'other_design') {
    const size = sizeLabel(plan.sizeSlugs)
    if (n === 1) return `Here is another design${size ? ` in ${size}` : ''} you might like:`
    if (size) return `Here are ${n} other designs in ${size} you might like:`
    return `Here are ${n} other designs you might like:`
  }

  const headline = (args.headline ?? '').trim().replace(/:+\s*$/, '')
  if (headline) {
    return `${headline}:`
  }

  const size = sizeLabel(plan.sizeSlugs)
  if (size) return `Here are ${n} options in ${size}:`
  return n === 1 ? 'Here is a product photo:' : `Here are ${n} product photos:`
}

/**
 * Text reply for a matched product that has no image to send. The name,
 * size, price and link are the sale; a missing size is the only question.
 */
export function photoMatchText(item: CatalogueItem, sizeKnown: boolean): string {
  const detail = [item.size, item.priceLabel, item.inStock ? null : 'Out of stock']
    .filter(Boolean)
    .join(' — ')
  const lines = [`This looks like our ${item.name}.`, detail, item.permalink].filter(Boolean)
  if (!sizeKnown) lines.push('Which size do you need?')
  return lines.join('\n')
}

function sizeLabel(slugs: readonly string[] | undefined): string | null {
  if (!slugs || slugs.length === 0) return null
  const labels: Record<string, string> = {
    single: 'Single',
    'king-single': 'King Single',
    double: 'Double',
    queen: 'Queen',
    king: 'King',
    'super-king': 'Super King',
  }
  return slugs.map((s) => labels[s] ?? s).join(' / ')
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
    // Empty brackets left after a stripped "Name ($price)" or "Name ()" link.
    .replace(/\(\s*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return /[\p{L}\p{N}]/u.test(out) ? out : PHOTO_INTRO_FALLBACK
}
