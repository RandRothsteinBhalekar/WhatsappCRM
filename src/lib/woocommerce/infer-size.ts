/**
 * Some simple products publish an empty Size attribute. Queen-only sets
 * such as Autumn Petals still encode the size in the SKU (`QN`), the
 * category slug (`queen-only`), or the description ("Queen only").
 */

export interface InferredSize {
  size: string
  sizeSlug: string
}

export interface SizeCategory {
  name?: string | null
  slug?: string | null
}

const SKU_SIZE: Record<string, InferredSize> = {
  QN: { size: 'Queen', sizeSlug: 'queen' },
  DB: { size: 'Double', sizeSlug: 'double' },
  SK: { size: 'Super King', sizeSlug: 'super-king' },
  KS: { size: 'King Single', sizeSlug: 'king-single' },
  KG: { size: 'King', sizeSlug: 'king' },
  K: { size: 'King', sizeSlug: 'king' },
  SG: { size: 'Single', sizeSlug: 'single' },
}

/** Longest first so "super-king" in a category slug wins over "king". */
const CATEGORY_SIZES: { re: RegExp; size: InferredSize }[] = [
  { re: /super[\s-]?kings?/, size: { size: 'Super King', sizeSlug: 'super-king' } },
  { re: /king[\s-]?singles?/, size: { size: 'King Single', sizeSlug: 'king-single' } },
  { re: /queens?/, size: { size: 'Queen', sizeSlug: 'queen' } },
  { re: /doubles?/, size: { size: 'Double', sizeSlug: 'double' } },
  { re: /kings?/, size: { size: 'King', sizeSlug: 'king' } },
  { re: /singles?/, size: { size: 'Single', sizeSlug: 'single' } },
]

/**
 * Description text names every size in the fit chart. Only an exclusive
 * phrase ("Queen only", "Queen Size", "sized for Queen") is a size.
 */
const DESCRIPTION_SIZES: { re: RegExp; size: InferredSize }[] = [
  {
    re: /super[\s-]?kings?[\s-]+(?:only|size)|only[\s-]+super[\s-]?kings?|sized\s+for\s+super[\s-]?kings?|exclusively\s+in\s+super[\s-]?kings?/i,
    size: { size: 'Super King', sizeSlug: 'super-king' },
  },
  {
    re: /king[\s-]?singles?[\s-]+(?:only|size)|only[\s-]+king[\s-]?singles?|sized\s+for\s+king[\s-]?singles?|exclusively\s+in\s+king[\s-]?singles?/i,
    size: { size: 'King Single', sizeSlug: 'king-single' },
  },
  {
    re: /queens?[\s-]+(?:only|size)|only[\s-]+queens?|sized\s+for\s+queens?|exclusively\s+in\s+queens?/i,
    size: { size: 'Queen', sizeSlug: 'queen' },
  },
  {
    re: /doubles?[\s-]+(?:only|size)|only[\s-]+doubles?|sized\s+for\s+doubles?|exclusively\s+in\s+doubles?/i,
    size: { size: 'Double', sizeSlug: 'double' },
  },
  {
    re: /kings?[\s-]+(?:only|size)|only[\s-]+kings?|sized\s+for\s+kings?|exclusively\s+in\s+kings?/i,
    size: { size: 'King', sizeSlug: 'king' },
  },
  {
    re: /singles?[\s-]+(?:only|size)|only[\s-]+singles?|sized\s+for\s+singles?|exclusively\s+in\s+singles?/i,
    size: { size: 'Single', sizeSlug: 'single' },
  },
]

/** Strip tags and collapse whitespace so size phrases can be read. */
export function plainText(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#8211;|&#8212;|&ndash;|&mdash;/gi, '-')
    .replace(/&#\d+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Short description plus `Design:` / `Pattern:` lines from the long description. */
export function catalogueBlurb(
  shortHtml: string | null | undefined,
  descriptionHtml: string | null | undefined,
  max = 1500,
): string | null {
  const short = plainText(shortHtml ?? '')
  const description = plainText(descriptionHtml ?? '')
  const design = description.match(/\bdesign\s*:[^.]+/i)?.[0]?.trim() ?? ''
  const pattern = description.match(/\bpattern\s*:[^.]+/i)?.[0]?.trim() ?? ''
  const combined = [short, design, pattern].filter(Boolean).join(' ')
  return combined.slice(0, max) || null
}

/**
 * Extract the store's own "Included" / "What's Inside" line from raw HTML
 * before the blurb is truncated. Only that list counts — upsells ("Switch to
 * the 7-piece set — add the quilt cover") and size tables are ignored.
 */
export function includedItemsFrom(
  shortHtml: string | null | undefined,
  descriptionHtml: string | null | undefined,
): string | null {
  const extract = (html: string | null | undefined): string | null => {
    if (!html) return null
    const lines = html
      .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&#8211;|&#8212;|&ndash;|&mdash;/gi, '-')
      .replace(/&#8217;|&rsquo;/gi, "'")
      .replace(/&middot;|&#183;/gi, '·')
      .replace(/&#\d+;/g, ' ')
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)

    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(?:included|what['’]s\s+inside(?:\s*\([^)]*\))?)\s*:?\s*(.*)$/i)
      if (!m) continue
      const inline = m[1].trim()
      const candidate = inline.length >= 5 ? inline : (lines[i + 1] ?? '')
      if (candidate && /\b(?:sheet|pillowcase|quilt|comforter|cover|cushion)\b/i.test(candidate)) {
        return candidate.slice(0, 200)
      }
    }
    return null
  }
  return extract(shortHtml) ?? extract(descriptionHtml)
}

/** Care instructions and measurements the store published, when it did. */
export interface ProductSpecs {
  care?: string
  fit?: string
}

const CARE_SPEC_RE =
  /\b(?:machine[\s-]?wash\w*|cold\s+wash|warm\s+wash|gentle\s+(?:cycle|wash)|hand[\s-]?wash\w*|tumble[\s-]?dr\w*|line[\s-]?dr\w*|do\s+not\s+(?:bleach|iron|tumble)|care\s+instructions?|washing\s+instructions?)\b|\d{2}\s*(?:°|degrees)/i
const FIT_SPEC_RE =
  /\b\d{2,3}\s*(?:cm)?\s*[x×]\s*\d{2,3}|\b(?:deep|extra[\s-]deep)[\s-](?:pocket|wall|fitted)\w*|\b(?:wall|pocket|mattress)\s+(?:depth|height)\b|\d{2}\s*cm\s+(?:deep|wall|depth|drop|pocket)|\bfits?\s+mattress(?:es)?\s+up\s+to\b/i

export function productSpecsFrom(
  shortHtml: string | null | undefined,
  descriptionHtml: string | null | undefined,
): ProductSpecs | null {
  const lines = `${shortHtml ?? ''}\n${descriptionHtml ?? ''}`
    .replace(/<\/(?:p|div|li|h[1-6]|tr)>|<br\s*\/?>/gi, '\n')
    .split('\n')
    .flatMap((line) => plainText(line).split(/(?<=[.!?])\s+/))
    .map((line) => line.trim())
    .filter(Boolean)
  const pick = (re: RegExp) => [...new Set(lines.filter((l) => re.test(l)))].join(' ').slice(0, 400)
  const care = pick(CARE_SPEC_RE)
  const fit = pick(FIT_SPEC_RE)
  if (!care && !fit) return null
  return { ...(care ? { care } : {}), ...(fit ? { fit } : {}) }
}

/**
 * Whether a product includes a quilt cover. Uses the store's Included list
 * when present; falls back to 5+ piece sets when no list was published.
 */
export function includesQuiltCoverFrom(
  included: string | null | undefined,
  type: string,
  pieces: number | null,
): boolean {
  if (type === 'quilt_cover') return true
  if (included) return /\b(?:quilt|duvet|doona)\s*cover\b/i.test(included)
  return type === 'sheet_set' && pieces != null && pieces >= 5
}

function firstSize(text: string, rules: { re: RegExp; size: InferredSize }[]): InferredSize | null {
  for (const { re, size } of rules) {
    if (re.test(text)) return size
  }
  return null
}

function sizeFromCategories(categories: SizeCategory[]): InferredSize | null {
  const hits: InferredSize[] = []
  for (const category of categories) {
    const blob = `${category.slug ?? ''} ${category.name ?? ''}`.trim()
    if (!blob) continue
    const hit = firstSize(blob, CATEGORY_SIZES)
    if (hit && !hits.some((h) => h.sizeSlug === hit.sizeSlug)) hits.push(hit)
  }
  return hits.length === 1 ? hits[0] : null
}

/**
 * Size to use when the WooCommerce Size attribute has no term.
 * SKU wins, then a single unambiguous category, then the description.
 */
export function inferSize(args: {
  sku?: string | null
  categories?: SizeCategory[] | null
  text?: string | null
}): InferredSize | null {
  const sku = args.sku?.trim()
  if (sku) {
    const token = sku.match(/-([A-Za-z]{1,3})-\d+P$/i)?.[1]?.toUpperCase()
    if (token && SKU_SIZE[token]) return SKU_SIZE[token]
  }
  const fromCategory = sizeFromCategories(args.categories ?? [])
  if (fromCategory) return fromCategory
  const text = args.text?.trim()
  if (text) return firstSize(text, DESCRIPTION_SIZES)
  return null
}
