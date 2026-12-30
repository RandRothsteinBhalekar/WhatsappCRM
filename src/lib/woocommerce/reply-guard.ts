/**
 * Post-generation guard for catalogue-grounded replies:
 *  - a "I can't access the inventory / website / links" claim gets one
 *    corrective retry, then a deterministic product list or a handoff;
 *  - product URLs that are neither this turn's retrieved rows nor already
 *    shared in the chat are removed (no invented or guessed links);
 *  - a reply identical to the previous assistant message is not re-sent;
 *  - a reply cut off after a few words gets one retry, then a handoff;
 *  - product asks still get clickable links when the model forgot them;
 *  - an order reply that forgot its checkout link gets that link appended;
 *  - when everything asked for is sold out, the reply must say so (one
 *    retry, then the sold-out note is put first).
 * It only ever judges *capability* refusals — "we don't have that colour
 * in stock" is an honest answer and passes through.
 */
import { normalizePermalink, type CatalogueItem } from './catalogue'
import { checkoutUrlFor, orderLine, type ProductRetrieval } from './retrieve-products'
import { isStoreQuestion, narrowsSearch } from './shopper-language'

const CAPABILITY_REFUSAL_RE =
  /\b(?:do\s+not|don't|dont|cannot|can't|cant|unable\s+to|not\s+able\s+to)\s+(?:have\s+)?(?:real[\s-]?time\s+|direct\s+|live\s+)?(?:access|check|verify|browse|look\s+up|share|provide|send|confirm)\b[^.!?\n]{0,60}?\b(?:inventory|stock\s+(?:levels?|availability)|catalog(?:ue)?|website|product\s+links?|links?|real[\s-]?time\s+(?:data|information|info))\b/i

const URL_RE = /https?:\/\/[^\s<>()[\]"']+/gi
const PRODUCT_PATH_RE = /\/product\//i

export type GuardedReply =
  | { action: 'send'; text: string; fallback?: boolean }
  | { action: 'handoff'; reason: 'empty' | 'refusal' | 'duplicate' | 'truncated' | 'placeholder' | 'unsupported' }
  | {
      action: 'retry'
      reason: 'refusal' | 'duplicate' | 'truncated' | 'placeholder' | 'sold_out' | 'unsupported'
      instruction: string
    }

export type GuardRetrieval = Pick<
  ProductRetrieval,
  'configured' | 'plan' | 'items' | 'excerpts' | 'match' | 'headline' | 'isKnownPermalink' | 'soldOutNote'
> & Partial<Pick<ProductRetrieval, 'focused' | 'answer' | 'notice'>>

export const RETRY_INSTRUCTIONS = {
  refusal:
    'Correction: your previous draft claimed you cannot access the inventory, website or product links. That is false — the Live product catalogue and Catalogue facts in this prompt ARE the live store. Rewrite the reply from them, with product names, prices and their exact permalink URLs.',
  duplicate:
    'Correction: your previous draft repeated your last message word for word. Answer the customer\'s latest message specifically, using the Catalogue facts and product rows in this prompt.',
  truncated:
    'Correction: your previous draft stopped mid-sentence. Write the complete reply.',
  placeholder:
    'Correction: your previous draft contained a bracketed placeholder like [PRODUCT LINK] or [QUEEN 6-PIECE LINK]. Never invent placeholders. Rewrite using only exact permalink URLs from the Live product catalogue rows, or omit the link.',
  sold_out:
    'Correction: every product the customer asked for is out of stock (see Catalogue facts), but your previous draft did not say so. Start by saying it is out of stock, offer to let them know when it is back, then offer the in-stock alternatives from the facts.',
} as const

/** The reply tells the customer the item cannot be bought right now. */
const SAYS_SOLD_OUT_RE =
  /\bout\s+of\s+stock\b|\bsold\s+out\b|\bnot\s+(?:currently\s+|yet\s+)?(?:in\s+stock|available)\b|\bunavailable\b|\bno\s+longer\s+available\b|\bback\s+in\s+stock\b|\brestock/i

/** Bracketed KB sample placeholders the model sometimes copies verbatim. */
const PLACEHOLDER_RE =
  /\[(?:PRODUCT|QUEEN|KING|DOUBLE|SINGLE|SUPER[\s-]?KING|RAJAI|DOHAR|MATCHING|NEW\s+SIZE|LINK|URL|CATALOGUE|CHECKOUT)[^\]]*\]/i

export function hasPlaceholder(text: string): boolean {
  return PLACEHOLDER_RE.test(text)
}

export function isInventoryRefusal(text: string): boolean {
  return CAPABILITY_REFUSAL_RE.test(text)
}

/**
 * A provider occasionally stops after a few tokens ("You're very"). Flag short
 * multi-word replies with no sentence ending, link or emoji anywhere.
 */
export function looksCutOff(text: string): boolean {
  const t = text.trim()
  if (t.length === 0 || t.length > 60) return false
  if (t.split(/\s+/).length < 2) return false
  return !/[.!?…:;)।\]。！？]|https?:\/\/|\p{Extended_Pictographic}/u.test(t)
}

function trimUrl(url: string): string {
  return url.replace(/[.,;:!?*_]+$/, '')
}

/** Every product-page URL in `text`. */
export function productUrls(text: string): string[] {
  return [...text.matchAll(URL_RE)]
    .map((m) => trimUrl(m[0]))
    .filter((u) => PRODUCT_PATH_RE.test(u))
}

/** Remove product URLs the catalogue does not know. */
export function stripUnknownProductUrls(
  text: string,
  isKnown: (url: string) => boolean,
): { text: string; removed: number; known: number } {
  let removed = 0
  let known = 0
  const replaced = text.replace(URL_RE, (match) => {
    const url = trimUrl(match)
    if (!PRODUCT_PATH_RE.test(url)) return match
    if (isKnown(url)) {
      known++
      return match
    }
    removed++
    return match.slice(url.length)
  })
  if (removed === 0) return { text, removed, known }
  const cleaned = replaced
    .replace(/\(\s*\)/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').replace(/\s*[—–:-]\s*$/, '').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { text: cleaned, removed, known }
}

function productLine(item: CatalogueItem): string {
  return [item.name, item.size, item.priceLabel, item.permalink].filter(Boolean).join(' — ')
}

/** Deterministic reply from the retrieved rows. */
export function buildProductListReply(retrieval: Pick<GuardRetrieval, 'items' | 'headline'>, limit = 3): string {
  const lines = retrieval.items.slice(0, limit).map((i) => `• ${productLine(i)}`)
  if (lines.length === 0) return ''
  const headline = retrieval.headline || 'Here are some current options from our store:'
  return `${headline}\n\n${lines.join('\n')}`
}

function normalizeForCompare(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

function isDuplicate(text: string, previous: string | null | readonly string[]): boolean {
  if (!previous) return false
  const normalized = normalizeForCompare(text)
  if (typeof previous === 'string') {
    return normalized === normalizeForCompare(previous)
  }
  return previous.some((p) => normalized === normalizeForCompare(p))
}

/**
 * A product link may be sent only if it is one of this turn's retrieved rows or
 * was already shared in the chat. The model only ever sees those, so any other
 * catalogue URL was pattern-guessed and can point at the wrong size or colour.
 */
function citableUrlCheck(
  retrieval: GuardRetrieval,
  sharedUrls: readonly string[],
): (url: string) => boolean {
  const allowed = new Set(
    [...retrieval.items.map((i) => i.permalink), ...sharedUrls].map(normalizePermalink),
  )
  return (url) => retrieval.isKnownPermalink(url) && allowed.has(normalizePermalink(url))
}

export function guardProductReply(args: {
  text: string
  retrieval: GuardRetrieval
  previousAssistant: string | null
  /** All earlier assistant messages in the context window (for duplicate checks). */
  previousAssistants?: readonly string[]
  /** Product URLs already sent earlier in this conversation. */
  sharedUrls?: readonly string[]
  allowRetry: boolean
  /** Finds a claim the prompt does not support; returns the retry instruction. */
  checkClaims?: (text: string) => string | null
}): GuardedReply {
  const { retrieval, allowRetry } = args
  const prior =
    args.previousAssistants && args.previousAssistants.length > 0
      ? args.previousAssistants
      : args.previousAssistant
  const text = (args.text ?? '').trim()
  if (!text) return { action: 'handoff', reason: 'empty' }
  if (looksCutOff(text)) {
    return allowRetry
      ? { action: 'retry', reason: 'truncated', instruction: RETRY_INSTRUCTIONS.truncated }
      : { action: 'handoff', reason: 'truncated' }
  }
  if (hasPlaceholder(text)) {
    return allowRetry
      ? { action: 'retry', reason: 'placeholder', instruction: RETRY_INSTRUCTIONS.placeholder }
      : { action: 'handoff', reason: 'placeholder' }
  }

  const fallback = (): GuardedReply => {
    const list = retrieval.answer || buildProductListReply(retrieval)
    if (!list || isDuplicate(list, prior)) {
      return { action: 'handoff', reason: 'refusal' }
    }
    return { action: 'send', text: list, fallback: true }
  }

  if (retrieval.configured && isInventoryRefusal(text)) {
    if (allowRetry) {
      return { action: 'retry', reason: 'refusal', instruction: RETRY_INSTRUCTIONS.refusal }
    }
    return fallback()
  }

  const claim = args.checkClaims?.(text)
  if (claim) {
    if (allowRetry) return { action: 'retry', reason: 'unsupported', instruction: claim }
    const safe = fallback()
    return safe.action === 'send' ? safe : { action: 'handoff', reason: 'unsupported' }
  }

  const stripped = stripUnknownProductUrls(
    text,
    citableUrlCheck(retrieval, args.sharedUrls ?? []),
  )
  if (!stripped.text) return fallback()

  if (isDuplicate(stripped.text, prior)) {
    if (allowRetry) {
      return { action: 'retry', reason: 'duplicate', instruction: RETRY_INSTRUCTIONS.duplicate }
    }
    return { action: 'handoff', reason: 'duplicate' }
  }

  if (retrieval.plan.intent === 'order' && retrieval.items.length > 0) {
    const lines = retrieval.items.slice(0, 3).flatMap((item) => {
      const url = checkoutUrlFor(item)
      return url ? [`• ${orderLine(item, url)}`] : []
    })
    const forgotAll = lines.length > 0 && lines.every((line) => {
      const url = line.slice(line.lastIndexOf('https://'))
      return !stripped.text.includes(url)
    })
    if (forgotAll) {
      return { action: 'send', text: `${stripped.text}\n\n${lines.join('\n')}` }
    }
    if (new Set(retrieval.items.map((i) => i.sizeSlug)).size < 2) return { action: 'send', text: stripped.text }
    const sized = stripped.text.split('\n').map((line) => {
      const id = line.match(/add-to-cart=(\d+)/)?.[1]
      const hit = retrieval.items.find((i) => String(i.id) === id)
      if (!hit?.size || line.trim().startsWith('http') || line.toLowerCase().includes(hit.size.toLowerCase())) return line
      return line.replace(/https?:\/\//, `${hit.size} — $&`)
    })
    return { action: 'send', text: sized.join('\n') }
  }

  let finalText = stripped.text
  if (retrieval.focused && retrieval.notice?.includes('already our lowest') && retrieval.answer && !/lowest|cheapest|least\s+expensive|nothing|no\s+cheaper|isn['’]?t|don['’]?t\s+have|start|sast|sabse/i.test(finalText)) {
    return { action: 'send', text: retrieval.answer }
  }
  if (retrieval.soldOutNote && !SAYS_SOLD_OUT_RE.test(finalText)) {
    if (allowRetry) {
      return { action: 'retry', reason: 'sold_out', instruction: RETRY_INSTRUCTIONS.sold_out }
    }
    finalText = `${retrieval.soldOutNote}\n\n${finalText}`
  }

  const plan = retrieval.plan
  const latest = plan.latest ?? ''
  // An answer about a product already on screen needs no list under it.
  const answersOnly = !!retrieval.focused && !plan.recommend && plan.pick == null && !plan.wantsPhotos && !retrieval.notice && !/https?:\/\/|\blinks?\b/i.test(latest)
  const linkable =
    !answersOnly &&
    (plan.intent === 'search' || plan.intent === 'browse') &&
    retrieval.items.length > 0 &&
    (retrieval.match !== 'none' || stripped.known === 0)

  const FALSE_MISS_RE =
    /\b(?:don['’]?t|do not)\s+have\b|\bwe do not stock\b|\bno exact match\b/i

  // An exact catalogue hit should not open with a false "we don't have that"
  // sentence, whether or not the model remembered to include links.
  const honestMiss = !!retrieval.focused || plan.priceOrder === 'cheaper' || plan.relation?.kind === 'cheaper' || narrowsSearch(latest) || isStoreQuestion(latest) ||
    /\b(?:ship\w*|deliver\w*|cod|gift[\s-]?wrap\w*|payment|return)\b/i.test(latest)
  if (!honestMiss && retrieval.match === 'exact' && retrieval.items.length > 0 && FALSE_MISS_RE.test(finalText)) {
    const cleaned = finalText
      .replace(/^(?:[^\n.!?]|\.(?=\d))*(?:don['’]?t|do not)\s+have(?:[^\n.!?]|\.(?=\d))*[.!?]?\s*[\p{Extended_Pictographic}\uFE0F]*\s*/iu, '')
      .trim()
    finalText = cleaned || retrieval.headline || 'Here is a match from our store:'
  }

  if (linkable && stripped.known === 0) {
    const lower = finalText.toLowerCase()
    const named = retrieval.items.filter((i) => i.design && lower.includes(i.design.toLowerCase()))
    const links = (named.length > 0 ? named : retrieval.items)
      .slice(0, 3)
      .map((i) => `• ${productLine(i)}`)
      .join('\n')
    const lead =
      !honestMiss && retrieval.match === 'exact' && FALSE_MISS_RE.test(finalText)
        ? retrieval.headline || 'Here is a match from our store:'
        : finalText
    return { action: 'send', text: `${lead}\n\n${links}` }
  }

  if (linkable && plan.sizeSlugs.length > 1) {
    const linked = new Set(productUrls(finalText).map(normalizePermalink))
    const covered = new Set(retrieval.items.filter((i) => linked.has(normalizePermalink(i.permalink))).map((i) => i.sizeSlug))
    const missing = plan.sizeSlugs
      .filter((s) => !covered.has(s))
      .map((s) => retrieval.items.find((i) => i.sizeSlug === s && i.inStock))
      .filter((i): i is CatalogueItem => !!i)
    if (missing.length > 0) finalText = `${finalText}\n\n${missing.map((i) => `• ${productLine(i)}`).join('\n')}`
  }
  return { action: 'send', text: withSizes(finalText, retrieval.items) }
}

/** Two sizes in one list: each line has to say which size it is. */
function withSizes(text: string, items: CatalogueItem[]): string {
  if (new Set(items.map((i) => i.sizeSlug)).size < 2) return text
  return text
    .split('\n')
    .map((line) => {
      const urls = productUrls(line)
      if (urls.length !== 1) return line
      const item = items.find((i) => normalizePermalink(i.permalink) === normalizePermalink(urls[0]))
      if (!item?.size || line.toLowerCase().includes(item.size.toLowerCase())) return line
      return line.replace(urls[0], `${item.size} — ${urls[0]}`)
    })
    .join('\n')
}
