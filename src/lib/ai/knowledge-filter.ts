/**
 * Keeps unapproved knowledge out of customer replies and widens keyword
 * search so "how long will it take?" finds the delivery section. Pure.
 */

const DRAFT_RE =
  /^\s*status\s*:[^\n]*\b(?:draft|pending\s+approval|unapproved|not\s+approved|pilot\s+reference)\b|\bare\s+draft\s+values\b|\bsample\s+replies\s+are\s+guidance,?\s+not\s+(?:unconditional\s+)?facts\b/im

/**
 * The document says its own facts are drafts awaiting approval. Its sample
 * prices and policies must not reach customers until that notice is removed.
 */
export function isDraftKnowledge(content: string): boolean {
  return DRAFT_RE.test(content ?? '')
}

const STOPWORDS = new Set(
  ('a an the and or but if is are was were be been am do does did can could will would should shall may might must ' +
    'i me my we our us you your u it its this that these those there here what which who whom how when where why ' +
    'to of in on at for with from by about as into any some have has had get got please pls plz hi hello hey thanks ' +
    'thank ok okay yes no not so just also want need like know tell much many kya hai hain ka ki ke ko se me mein').split(' '),
)

const TOPICS: { re: RegExp; terms: string }[] = [
  { re: /\b(?:ship\w*|deliver\w*|postage|dispatch\w*|courier|arriv\w*|how\s+long|postcode|kab\s+tak|reach)\b/i, terms: 'shipping delivery dispatch' },
  { re: /\b(?:return\w*|refund\w*|exchang\w*|change\s+my\s+mind|wapas)\b/i, terms: 'return returns refund exchange' },
  { re: /\b(?:pay\w*|paypal|afterpay|zip|klarna|cod|cash|card|instal+ments?)\b/i, terms: 'payment pay' },
  { re: /\b(?:discount\w*|coupon\w*|promo\w*|voucher\w*|sale|offers?|deals?|price\s*match|match\s+that\s+price)\b/i, terms: 'discount offer promotion' },
  { re: /\b(?:wash\w*|care|iron\w*|dry\w*|shrink\w*)\b/i, terms: 'care wash washing' },
  { re: /\b(?:deep|depth|pocket|dimensions?|measurements?|fit|\d{2}\s*cm)\b/i, terms: 'depth measurements dimensions' },
  { re: /\b(?:located|location|address|pick\s*-?\s*up|pickup|collect|open|hours|showroom|store)\b/i, terms: 'location address pickup hours' },
  { re: /\b(?:gift[\s-]?wrap\w*|gift\s+(?:note|message|pack\w*))\b/i, terms: 'gift wrapping' },
  { re: /\b(?:phone|email|contact)\b/i, terms: 'contact phone email' },
  { re: /\b(?:warranty|guarantee)\b/i, terms: 'warranty guarantee' },
]

/** The query without filler words, plus the usual names of its topic. */
export function knowledgeQuery(text: string): string {
  const words = (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1 && !STOPWORDS.has(w))
  const extra = TOPICS.filter((t) => t.re.test(text)).flatMap((t) => t.terms.split(' '))
  const all = [...new Set([...extra, ...words])].slice(0, 24)
  return all.length > 0 ? all.join(' ') : text
}
