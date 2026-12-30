/**
 * Catches claims in a model reply that nothing given to the model supports:
 * invented prices and products, goods the store does not sell, payment
 * methods, delivery times, discounts, care and fit advice, and promises
 * that the team will follow up. Pure.
 */
import type { ProductRetrieval } from '@/lib/woocommerce/retrieve-products'
import { detailTopicOf } from '@/lib/woocommerce/shopper-language'

export interface ClaimContext {
  retrieval: Pick<ProductRetrieval, 'plan' | 'items' | 'facts' | 'store'>
  /** Approved knowledge and the business's own instructions. */
  approved: string
  /** What the customer wrote in this chat. */
  customer: string
  /** The customer's latest message. */
  latest: string
  /** Earlier bot replies. */
  history: string
}

/** The business's own instructions without their prohibitions, which mention topics only to forbid them. */
export function approvedInstructions(prompt: string | null | undefined): string {
  return (prompt ?? '')
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((s) => !/\b(?:never|don['’]?t|do\s+not|avoid|must\s+not|should\s+not|no\s+invent|not\s+approved|unapproved|draft|sample|placeholders?|not\s+configured|untrusted)\b/i.test(s))
    .join('\n')
}

const MONEY_RE = /(?:A?\$|AUD\s?)\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/gi

function amounts(text: string): number[] {
  return [...text.matchAll(MONEY_RE)].map((m) => Number(`${m[1].replace(/,/g, '')}.${m[2] ?? '0'}`))
}

const HEDGE_RE =
  /\b(?:can['’]?t|cannot|can\s+not|unable\s+to|not\s+able\s+to|don['’]?t\s+have|do\s+not\s+have|not\s+sure|unsure|isn['’]?t\s+(?:listed|confirmed)|not\s+(?:listed|confirmed|specified)|no\s+(?:confirmed\s+)?(?:info|details?)|team\s+can\s+(?:check|confirm)|need\s+to\s+check|confirm\s+nahi|nahi\s+(?:bata|kar\s+sak)|jaankari\s+nahi|pata\s+nahi)\b|पुष्टि|जानकारी नहीं/i

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?।])\s+|\n+/).map((s) => s.trim()).filter(Boolean)
}

/** Claims that need backing in approved knowledge. */
const POLICY_CLAIMS: { name: string; claim: RegExp; backing: RegExp; denial?: boolean }[] = [{
    name: 'whether discounts are running',
    claim: /\b(?:no|don['’]?t\s+(?:currently\s+)?have|do\s+not\s+(?:currently\s+)?have|aren['’]?t|not\s+(?:currently\s+)?(?:running|offering))\s+(?:any\s+)?(?:current(?:ly)?\s+|active\s+|ongoing\s+)?(?:discounts?|offers?|promotions?|promos?|sales?|coupons?)\b(?!\s+(?:info|details))/i,
    backing: /\b(?:discount|offer|promotion|sale)\b/i,
    denial: true,
  },
  { name: 'PayPal', claim: /\bpay\s?pal\b/i, backing: /\bpay\s?pal\b/i },
  { name: 'Afterpay', claim: /\bafter\s?pay\b/i, backing: /\bafter\s?pay\b/i },
  { name: 'Zip Pay', claim: /\bzip(?:\s?pay)?\b/i, backing: /\bzip(?:\s?pay)?\b/i },
  { name: 'Klarna', claim: /\bklarna\b/i, backing: /\bklarna\b/i },
  { name: 'cash on delivery', claim: /\bcash\s+on\s+delivery\b|\bcod\b/i, backing: /\bcash\s+on\s+delivery\b|\bcod\b/i },
  { name: 'free shipping', claim: /\bfree\s+(?:standard\s+)?(?:shipping|delivery|postage)\b/i, backing: /\bfree\s+(?:standard\s+)?(?:shipping|delivery|postage)\b/i },
  { name: 'delivery coverage', claim: /\b(?:australia[\s-]wide|nationwide|international(?:ly)?|worldwide|interstate)\b|\bwe\s+(?:do\s+)?(?:ship|deliver)\s+to\b/i, backing: /\b(?:ship\w*|deliver\w*)\b/i },
  { name: 'a delivery time', claim: /\b\d+\s*(?:[-–]|to)?\s*\d*\s*(?:business\s+|working\s+)?(?:days?|weeks?)\b/i, backing: /\b\d+\s*(?:[-–]|to)?\s*\d*\s*(?:business\s+|working\s+)?(?:days?|weeks?)\b/i },
  { name: 'a discount', claim: /\b\d+\s*%\s*(?:off|discount)\b|\b(?:no|don['’]?t\s+have\s+any|aren['’]?t\s+any|not\s+running\s+any)\s+(?:current\s+|active\s+)?(?:discounts?|offers?|promotions?|sales?)\b|\bprices?\s+(?:are|is)\s+fixed\b|\bfixed\s+pric/i, backing: /\b(?:discount|offer|promotion|fixed|sale)\b/i },
  { name: 'a store location', claim: /\bonline[\s-](?:only|first)\b|\b(?:entirely|fully|purely|exclusively|solely|only|just)\s+(?:operat\w+\s+|sell\w*\s+|run\s+)?online\b|\b(?:no|don['’]?t\s+have|do\s+not\s+have|without)\s+(?:an?\s+|any\s+)?(?:physical|retail|walk[\s-]?in|brick)\b|\bwe(?:['’]re|\s+are)\s+(?:based|located)\s+in\b|\bour\s+(?:showroom|warehouse)\b/i, backing: /\b(?:online[\s-](?:only|first)|only\s+online|physical|showroom|pick\s*-?up|located|based\s+in|address|warehouse)\b/i },
  { name: 'customer reviews', claim: /\b(?:check(?:\s+out)?|see|read|view|find|browse|look\s+at)\b[^.!?]{0,40}\b(?:reviews?|ratings?|testimonials?)\b|\b(?:reviews?|ratings?)\s+(?:are|can\s+be)\s+(?:available|found|on)\b|\b(?:happy|satisfied|loyal)\s+customers\b|\b(?:highly|top|well)[\s-]rated\b|\b100%\s+(?:legit\w*|genuine|safe|trusted)\b|\btrusted\s+by\b/i, backing: /\b(?:reviews?|ratings?|testimonials?|trusted)\b/i },
  { name: 'gift wrapping', claim: /\b(?:we\s+(?:can|will|do|offer)|i\s+can)\s+(?:\w+\s+)?(?:gift[\s-]?)?wrap/i, backing: /\bgift[\s-]?wrap/i },
  { name: 'a confirmation or tracking email', claim: /\b(?:confirmation|tracking)\s+(?:e-?mail|link|sms|details|number|info\w*)\b|\breceive\s+an?\s+(?:e-?mail|confirmation|sms|update)\b|\b(?:we|they)(?:['’]ll|\s+will)\s+(?:e-?mail|text|notify|update|send)\s+you\b/i, backing: /\b(?:confirmation|tracking)\b/i },
  { name: 'an order status', claim: /\b(?:getting|preparing|packing|processing)\s+(?:it|your\s+order)\b|\b(?:is|are|been)\s+(?:being\s+)?(?:prepared|processed|packed|dispatched|shipped|on\s+(?:its|the)\s+way)\b|\bready\s+(?:to|for)\s+(?:dispatch|ship\w*)\b/i, backing: /(?!)/ },
]

const CARE_CLAIM_RE =
  /\b(?:machine[\s-]?wash\w*|(?:cold|warm|hot|gentle)\s+(?:water|wash|cycle)|tumble|line[\s-]?dr\w*|detergent|bleach|hand[\s-]?wash|\d{2}\s*°)/i
const FIT_CLAIM_RE = /\bdeep[\s-]?(?:pocket|wall)\w*|\b(?:will|should|does|easily|perfectly)\s+fit\b|\bfits?\s+(?:a|your|mattress\w*)\b|\d{2}\s*cm/i
const PROMISE_RE =
  /\b(?:i|we)(?:['’]ve|\s+have|['’]ll|\s+will)\s+(?:already\s+)?(?:pass(?:ed)?|forward(?:ed)?|escalat\w*|arrang\w*|notif\w*\s+(?:our|the)\s+team|ask(?:ed)?\s+(?:our|the|someone)|inform(?:ed)?\s+(?:our|the))\b|\b(?:someone|our\s+team|the\s+team|a\s+team\s+member)\s+(?:will|shall)\s+(?:contact|call|reach|get\s+back|follow\s+up|reply|assist|be\s+in\s+touch)\b|\b(?:i|we)(?:['’]ll|\s+will)\s+(?:check\s+(?:with|on|and)|find\s+out|get\s+back|follow\s+up|look\s+into)\b/i
const CONDITIONAL_RE = /\b(?:if|once|when|after|share|send|provide|could\s+you|can\s+you|would\s+you|ask\s+to|order\s+number)\b|\?/i

const PRODUCT_NAME_RE =
  /\b((?:[A-Z][a-z]+\s+){1,3})(?:\d[\s-]?[Pp]iece\s+)?(?:(?:[Qq]uilt\s+[Cc]over|[Bb]edsheet|[Bb]edding|[Ss]heet|[Cc]otton)\s+)?(?:[Ss]et|[Cc]omforter)\b/g
const GENERIC_NAME_WORDS = new Set(
  ('the our a an this that these king queen super double single standard pure cotton feel premium luxury complete full matching ' +
    'australian classic floral geometric botanical abstract plain white blue green grey gray pink red black beige neutral ' +
    'try here is in for with and or of your each every any all both great lovely beautiful soft new other another one ' +
    'check see take consider choose recommend suggest explore browse enjoy get buy view shop we i you it yes sure hello hi welcome absolutely perfect sorry unfortunately currently available featuring introducing discover satin linen silk bamboo microfibre microfiber percale sateen jersey flannel egyptian organic kids children guest master hotel reversible printed patterned striped embroidered lightweight warm cosy cozy piece quilt cover sheet bedsheet bedding bed summer winter traditional modern elegant cheapest affordable budget').split(' '),
)

function inventedName(text: string, ctx: ClaimContext): string | null {
  const designs = ctx.retrieval.store?.designs ?? []
  if (designs.length === 0) return null
  const known = new Set(designs.flatMap((d) => d.split(/[^a-z0-9]+/)))
  const said = `${ctx.customer} ${ctx.approved} ${ctx.history}`.toLowerCase()
  for (const m of text.matchAll(PRODUCT_NAME_RE)) {
    const words = m[1].trim().toLowerCase().split(/\s+/).filter((w) => !GENERIC_NAME_WORDS.has(w))
    if (words.length >= 2 && !words.some((w) => known.has(w) || said.includes(w))) return m[0]
  }
  return null
}

function inventedPrice(text: string, ctx: ClaimContext): number | null {
  const store = ctx.retrieval.store
  if (!store || store.prices.length === 0) return null
  const allowed = new Set<number>([...store.prices, ...amounts(ctx.approved), ...amounts(ctx.history), ...amounts(ctx.retrieval.facts.join(' '))])
  for (const n of ctx.customer.match(/\d+(?:\.\d+)?/g) ?? []) allowed.add(Number(n))
  const shown = ctx.retrieval.items.map((i) => i.priceAmount).filter((p): p is number => p != null)
  for (const p of shown) {
    for (let q = 2; q <= 10; q++) allowed.add(Math.round(p * q * 100) / 100)
    for (const o of shown) {
      allowed.add(Math.round((p + o) * 100) / 100)
      allowed.add(Math.round(Math.abs(p - o) * 100) / 100)
    }
  }
  return amounts(text).find((a) => !allowed.has(a)) ?? null
}

/** The first unsupported claim in `text`, described for the retry, or null. */
export function unsupportedClaim(text: string, ctx: ClaimContext): string | null {
  // Keep the full stop after a link, or the next sentence merges into this one.
  const body = text.replace(/https?:\/\/[^\s]*[^\s.,;:!?)]/g, ' ')
  const facts = ctx.retrieval.facts.join('\n')
  const price = inventedPrice(body, ctx)
  if (price != null) return `the amount $${price} is not in the catalogue or knowledge base`
  const name = inventedName(body, ctx)
  if (name) return `"${name}" is not a product in our catalogue`

  const parts = sentences(body)
  for (const word of ctx.retrieval.store?.notSold ?? []) {
    const re = new RegExp(`\\b${word}s?\\b`, 'i')
    const offers = parts.some(
      (s) => re.test(s) && !/\b(?:not|no|don['’]?t|isn['’]?t|aren['’]?t|nahi|unavailable|sorry|unfortunately)\b/i.test(s),
    )
    if (offers) return `we do not sell ${word}`
  }

  for (const { name: label, claim, backing, denial } of POLICY_CLAIMS) {
    if (backing.test(ctx.approved)) continue
    const asserted = parts.some(
      (s) => !s.endsWith('?') && s.split(/,\s*(?:but|so|however)\s+|\s+(?:but|because|since|as\s+we)\s+|;\s*/i).some((c) => claim.test(c) && (denial || !HEDGE_RE.test(c))),
    )
    if (asserted) return `${label} is not confirmed in the knowledge base`
  }

  const topic = ctx.retrieval.plan.detail ?? detailTopicOf(ctx.latest)
  if (topic === 'care' && !CARE_CLAIM_RE.test(`${ctx.approved}\n${facts.replace(/The product listing gives no[^\n]*/g, '')}`)) {
    if (parts.some((s) => CARE_CLAIM_RE.test(s) && !HEDGE_RE.test(s))) return 'care instructions are not listed for this product'
  }
  if (topic === 'fit' && !/measurements:/.test(facts) && !/\b(?:depth|deep|pocket|\d{2}\s*cm)\b/i.test(ctx.approved)) {
    if (parts.some((s) => FIT_CLAIM_RE.test(s) && !HEDGE_RE.test(s) && !s.endsWith('?'))) return 'measurements are not listed for this product'
  }
  if (parts.some((s) => PROMISE_RE.test(s) && !CONDITIONAL_RE.test(s))) {
    return 'you promised a follow-up that will not happen; tell them they can ask to speak to our team'
  }
  return null
}

export function claimRetryInstruction(claim: string): string {
  return `Correction: your previous draft made an unsupported claim (${claim}). Rewrite the reply using only the facts in this prompt. Where a detail is missing, say you can't confirm it and that they can ask to speak to our team.`
}
