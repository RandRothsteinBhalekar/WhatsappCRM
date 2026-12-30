/**
 * Everyday shopping wording the catalogue planner reads: typos, Hinglish and
 * Hindi, budgets, price preferences, "the second one", and questions about
 * the product already on screen. Pure.
 */

const REWRITES: [RegExp, string][] = [
  [/\b(?:something|bedding|sheets?|bedsheets?|bed)\s+for\s+(?:one|1|a\s+single)\s+person\b/gi, 'single bedding'],
  [/सुपर\s*किंग/g, ' super king '],
  [/किंग/g, ' king '],
  [/क्वीन|क्विन/g, ' queen '],
  [/डबल/g, ' double '],
  [/सिंगल/g, ' single '],
  [/बेडशीट|बेड\s*शीट|चादर|चद्दर/g, ' bedsheet '],
  [/रजाई|रज़ाई/g, ' rajai '],
  [/दोहर/g, ' dohar '],
  [/कीमत|दाम|रेट|कितने|कितना/g, ' price '],
  [/साइज़|साइज/g, ' size '],
  [/रंग/g, ' colour '],
  [/डिज़ाइन|डिजाइन/g, ' design '],
  [/कॉटन|सूती/g, ' cotton '],
  [/सस्ती|सस्ता/g, ' cheap '],
  [/नीला|नीली|नीले/g, ' blue '],
  [/लाल/g, ' red '],
  [/हरा|हरी|हरे/g, ' green '],
  [/सफ़ेद|सफेद/g, ' white '],
  [/गुलाबी/g, ' pink '],
  [/पीला|पीली/g, ' yellow '],
  [/काला|काली/g, ' black '],
  [/\b(?:qeen|quen|queeen|quenn|kween|quean|qween|queem)\b/gi, 'queen'],
  [/\b(?:kng|kingg|kiing|knig)\b/gi, 'king'],
  [/\b(?:doubel|doule|duble|doulbe|dobule)\b/gi, 'double'],
  [/\b(?:singel|singal|sigle)\b/gi, 'single'],
  [/\b(?:bed\s*shet|bedseet|bedsheat|bed\s*sheat|bedshit|bedshhet|badsheet|bet\s*sheet|bedsheet)(s?)\b/gi, 'bedsheet$1'],
  [/\b(?:chaddar|chaadar|chadar|chader|chadre|chadar)s?\b/gi, 'bedsheet'],
  [/\b(?:qulit|quilt|qiult|qwilt|quilit)\b/gi, 'quilt'],
  [/\b(?:comfoter|comfertor|comfoter|comfortr|comfrter)(s?)\b/gi, 'comforter$1'],
  [/\b(?:prize|pirce|prcie|prise|rpice|keemat|kimat|qeemat)\b/gi, 'price'],
  [/\b(?:neela|neeli|neele|nila|nili)\b/gi, 'blue'],
  [/\b(?:laal|lal)\b/gi, 'red'],
  [/\b(?:hara|hari|hare)\b(?=\s+(?:rang|colou?r|wal|val|bedsheet|design))/gi, 'green'],
  [/\b(?:safed|sufaid|safaid)\b/gi, 'white'],
  [/\b(?:gulabi)\b/gi, 'pink'],
  [/\b(?:peela|peeli|pila|pili)\b/gi, 'yellow'],
  [/\b(?:kaala|kaali|kala|kali)\b/gi, 'black'],
  [/\b(?:sooti|suti)\b/gi, 'cotton'],
  [/\b(?:phool|flower(?:y|ed)?)\b/gi, 'floral'],
]

/** Map typos and Hindi wording onto the words the planner knows. Links are left alone. */
export function normalizeShopperText(text: string): string {
  return text
    .split(/(https?:\/\/\S+)/i)
    .map((part, i) => {
      if (i % 2 === 1) return part
      let out = part.replace(/[‘’]/g, "'")
      for (const [re, to] of REWRITES) out = out.replace(re, to)
      return out
    })
    .join('')
}

const NOT_MONEY = String.raw`(?!\s*(?:cm|mm|inch|%|tc|thread|gsm|piece|pc|pcs|-piece|x\s*\d|days?|weeks?|hours?|years?|sets?|people|kg))`
const NUM = String.raw`(\d{2,4}(?:\.\d{1,2})?)`
const CUR = String.raw`(?:aud\s*|a?\$\s*)`

const RANGE_RES = [
  new RegExp(String.raw`\bbetween\s*${CUR}?${NUM}\s*(?:and|to|-)\s*${CUR}?${NUM}${NOT_MONEY}`, 'i'),
  new RegExp(String.raw`${CUR}${NUM}\s*(?:-|to)\s*${CUR}?${NUM}${NOT_MONEY}`, 'i'),
  new RegExp(String.raw`\b${NUM}\s*(?:-|to|se)\s*${NUM}\s*(?:aud|dollars?|bucks?|ke\s+beech)\b`, 'i'),
]
const AROUND_RE = new RegExp(
  String.raw`\b(?:around|about|approx(?:imately)?|roughly|roughly\s+around|close\s+to|near)\s*(?:${CUR}${NUM}|${NUM}\s*(?:aud|dollars?|bucks?))`,
  'i',
)
const BUDGET_RE = new RegExp(
  String.raw`\bbudget\s*(?:is|of|:|=|-|hai|around|about|approx)?\s*(?:around|about|is)?\s*${CUR}?${NUM}${NOT_MONEY}|${CUR}?${NUM}\s*(?:aud|dollars?)?\s*(?:budget|ka\s+budget|tak\s+ka)\b`,
  'i',
)
const HAGGLE_RE = new RegExp(
  String.raw`\b(?:can|could|will|would)\s+(?:you|u)\s+(?:(?:do|give|sell|let)\b[^.?!$]{0,20}?(?:${CUR}${NUM}|${NUM}\s*(?:aud|dollars?|bucks?)\b)|do\s+(?:it\s+)?(?:for\s+)?${NUM}\s*\??\s*$)|${CUR}?${NUM}\s*(?:dollars?|aud)?\s*(?:me|mein|main)\s+(?:de\s*do|doge|milega|milegi|ho\s*jayega)`,
  'i',
)

export interface Budget {
  max: number
  min: number | null
}

/** Budgets phrased as a range, "around $150", "my budget is 100" or "can you do $80?". */
export function extraBudget(text: string): Budget | null {
  for (const re of RANGE_RES) {
    const m = text.match(re)
    if (m) {
      const a = Number(m[1])
      const b = Number(m[2])
      if (a > 0 && b > 0) return { min: Math.min(a, b), max: Math.max(a, b) }
    }
  }
  const around = text.match(AROUND_RE)
  if (around) {
    const n = Number(around[1] ?? around[2])
    return { min: Math.round(n * 0.75), max: Math.round(n * 1.1) }
  }
  for (const re of [BUDGET_RE, HAGGLE_RE]) {
    const m = text.match(re)
    const n = m ? Number(m.slice(1).find(Boolean)) : NaN
    if (Number.isFinite(n) && n >= 10) return { min: null, max: n }
  }
  return null
}

export type PriceOrder = 'low' | 'high' | 'cheaper'

const CHEAPER_ASK_RE =
  /\b(?:too|very|so|bit|little|quite|really|way)\s+(?:expensive|pricey|pricy|costly|dear|steep|much\s+money)\b|\b(?:that'?s|this\s+is|it'?s|these\s+are|they'?re)\s+(?:expensive|pricey|costly|steep)\b|\b(?:cheaper|less\s+expensive|lower\s+(?:price|cost|priced)|more\s+affordable|out\s+of\s+(?:my\s+)?budget|over\s+(?:my\s+)?budget|above\s+(?:my\s+)?budget)\b|\b(?:mehenga|mehnga|mahenga|mehngi|mehengi|mahangi|mehenge|mehnge)\b|\b(?:isse|inse|thoda|thodi|aur)\s+(?:sasta|sasti|saste|kam)\b|\bkam\s+(?:price|rate|daam)\b/i
const LOW_ASK_RE =
  /\b(?:cheapest|cheap|inexpensive|affordable|economical|economy|budget[\s-]?(?:friendly|option|one|range)?|lowest|least\s+expensive|entry[\s-]?level|sasta|sasti|saste|low[\s-]?(?:price|cost|priced))\b|\bnot\s+(?:too|very|so|that)?\s*(?:expensive|pricey|costly)\b/i
const HIGH_ASK_RE =
  /\b(?:most\s+(?:premium|expensive|luxurious|luxury|costly|pricey)|(?:top|highest|best)[\s-](?:of\s+the\s+(?:line|range)|end|priced|quality|range)|priciest|dearest|luxury|luxurious|premium|high[\s-]?end|sabse\s+(?:accha|acha|achha|badhiya|acchi|achi))\b/i

export function priceOrderOf(text: string): PriceOrder | null {
  if (/\bnot\s+(?:too|very|so|that)?\s*(?:expensive|pricey|costly)\b/i.test(text)) return 'low'
  if (CHEAPER_ASK_RE.test(text)) return 'cheaper'
  if (HIGH_ASK_RE.test(text)) return 'high'
  if (LOW_ASK_RE.test(text)) return 'low'
  return null
}

export type MaterialWish = 'cotton' | 'cotton_feel'

export function materialOf(text: string): MaterialWish | null {
  if (/\bcotton[\s-]?feel\b|\bmicro[\s-]?fib(?:er|re)\b|\bpoly(?:ester|cotton)\b/i.test(text)) {
    return /\b(?:not|no|without|non)\s+(?:poly|micro)|cotton\s+or\s+poly/i.test(text) ? null : 'cotton_feel'
  }
  if (/\b(?:100\s*%?\s*(?:pure\s+)?|pure\s+|real\s+|only\s+|genuine\s+|full\s+)cotton\b|\bcotton\s+(?:only|ones?|bedsheets?|sheets?|sets?|quilt|wala|wali|wale)\b/i.test(text)) {
    return 'cotton'
  }
  return null
}

const PATTERN_WISHES: [RegExp, string][] = [
  [/\bflorals?\b|\bflowery\b/i, 'floral'],
  [/\b(?:botanical|leafy|leaf|tropical|leaves)\b/i, 'botanical'],
  [/\b(?:geometric|stripes?|striped|stripy|checked|checkered|checks|gingham|plaid|chevron)\b/i, 'geometric'],
  [/\b(?:paisley|damask|mandala|traditional|block[\s-]?print|ornamental|baroque)\b/i, 'ornamental'],
  [/\b(?:abstract|watercolou?r|marble|tie[\s-]?dye)\b/i, 'abstract'],
  [/\b(?:plain|solid(?:\s+colou?r)?|no\s+pattern|without\s+(?:a\s+)?pattern|minimalist|sada|saada)\b/i, 'plain'],
]

export function patternsOf(text: string): string[] {
  return PATTERN_WISHES.filter(([re]) => re.test(text)).map(([, family]) => family)
}

const ORDINALS: Record<string, number> = {
  first: 0, '1st': 0, pehla: 0, pehli: 0, pahla: 0, pahli: 0, pehle: 0,
  second: 1, '2nd': 1, dusra: 1, doosra: 1, dusri: 1, doosri: 1, dusre: 1,
  third: 2, '3rd': 2, teesra: 2, tisra: 2, teesri: 2, tisri: 2,
  fourth: 3, '4th': 3, fifth: 4, '5th': 4,
  last: -1, aakhri: -1, akhiri: -1, aakhiri: -1,
}
const ORD = Object.keys(ORDINALS).join('|')
const ORDINAL_RE = new RegExp(
  String.raw`\b(${ORD})\s+(?:one|option|design|set|product|item|choice|pic|photo|picture|image|link|wala|wali|vala|vali|waala)\b|\b(?:take|want|like|love|prefer|choose|pick|go\s+(?:with|for)|get|buy|have)\s+(?:the\s+)?(${ORD})\b(?!\s+(?:time|week|month|year|night|day|wash|thing|bed|room|bedroom|order|floor))`,
  'i',
)
const NUMBERED_RE =
  /\b(?:number|no\.?|option|item|#)\s*([1-5])\b(?!\s*(?:-?\s*piece|pc|sets?|of))|^\s*([1-5])\s*[.!]?\s*$/i

/** Picks by price among the products shown. */
export const CHEAPEST_PICK = -2
export const PRICIEST_PICK = -3

/** Position in the list just shown: 0-based, -1 for "the last one", or null. */
export function ordinalOf(text: string): number | null {
  if (/\bthe\s+(?:cheaper|cheapest|less\s+expensive|least\s+expensive|lower[\s-]priced)\s+(?:one|option|of)\b/i.test(text)) return CHEAPEST_PICK
  if (/\bthe\s+(?:more|most)\s+expensive\s+(?:one|option|of)\b/i.test(text)) return PRICIEST_PICK
  const m = text.match(ORDINAL_RE)
  if (m) return ORDINALS[(m[1] ?? m[2]).toLowerCase()]
  const n = text.match(NUMBERED_RE)
  return n ? Number(n[1] ?? n[2]) - 1 : null
}

const MORE_RE =
  /^\s*(?:(?:show|send|give)\s+(?:me\s+)?)?(?:(?:any|some|a\s+few|few|got\s+any|have\s+you\s+got|do\s+you\s+have)\s+)?(?:more|others?|next|something\s+else|anything\s+else|what\s+else(?:\s+(?:do\s+)?(?:you|u)\s+(?:have|got))?|else)(?:\s+(?:please|pls|plz|options?|ones?))?\s*[?!.]*\s*$|\b(?:show|see|send|got|have)\s+(?:me\s+|us\s+)?(?:some\s+|any\s+|a\s+few\s+)?(?:more|others|something\s+else|anything\s+else)\b(?!\s+(?:info|detail|about|pics?|photos?|pictures?|images?|of\s+(?:this|it|that)))|\b(?:none\s+of\s+(?:these|those|them)|(?:don'?t|do\s+not|dont)\s+like\s+(?:any|these|those|them|this|it)|not\s+(?:a\s+)?fan|not\s+my\s+(?:style|taste))\b|\b(?:koi\s+aur|aur\s+(?:koi|kuch|dikhao|designs?)|kuch\s+(?:aur|or)|doosr[aei]\s+designs?|dusr[aei]\s+designs?|alag\s+designs?|pasand\s+nahi)\b/i

/** "more", "anything else?", "none of these". */
export function wantsMore(text: string): boolean {
  return MORE_RE.test(text)
}

export type DetailTopic = 'contents' | 'material' | 'care' | 'fit' | 'comfort' | 'general'

const DETAIL_RES: [DetailTopic, RegExp][] = [
  ['care', /\b(?:wash(?:able|ing|ed)?|tumble|dryer|drying|dry\s+clean|iron(?:ing)?|shrink\w*|care\s+instructions?|bleach|fade|fading|dho\w*\s+sakte)\b/i],
  ['fit', /\b(?:deep\s+(?:pocket|wall|mattress)|(?:how|too)\s+deep|depth|pocket|dimensions?|measurements?|measure|size\s+(?:chart|guide)|\d{2,3}\s*cm)\b|\b(?:will|does|would|do)\b[^.?!]{0,30}\bfit\b|\bfits?\s+(?:a|my|on|over)\b/i],
  ['contents', /\b(?:included|includes?|inclusions?|contents?|inside)\b|\bwhat(?:'s|\s+is|\s+all)?\s+(?:comes?|do\s+i\s+get|is\s+in|in\s+the)\b|\bwhats\s+(?:in|included)\b|\b(?:comes?|come)\s+with\b|\bhow\s+many\s+(?:pillow\w*|pieces|sheets)\b|\b(?:kya|kitne)\s+(?:kya\s+)?(?:aata|aati|aate|milta|milti|milte|hota)\b|\bisme\s+kya\b/i],
  ['material', /\b(?:material|fabric|made\s+(?:of|from|out\s+of)|composition|thread\s*count|tc|gsm|kapda|kapra)\b|\b(?:is|are)\s+(?:it|this|that|they|these|those)\b[^.?!]{0,20}\b(?:cotton|linen|polyester|satin|silk|bamboo)\b|\bcotton\s+(?:hai|h)\b/i],
  ['comfort', /\b(?:soft|softness|breathab\w*|cooling|warm|warmer|cooler|quality|hypoallergenic|allerg\w*|wrinkle|itchy|comfortable|comfy|durable)\b/i],
  ['general', /\b(?:tell\s+me\s+more|more\s+(?:info|information|details?)|details?|describe|what\s+(?:colou?r|size|pattern)\s+is\s+(?:it|this|that)|difference\s+between)\b|\b(?:is|are)\s+(?:it|this|that|they|these)\s+(?:still\s+)?(?:in\s+stock|available)\b/i],
]

/** A question about the product on screen, as opposed to a new search. */
export function detailTopicOf(text: string): DetailTopic | null {
  for (const [topic, re] of DETAIL_RES) if (re.test(text)) return topic
  return null
}

const RECOMMEND_RE =
  /\b(?:recommend\w*|suggest\w*|which\s+(?:one|is\s+(?:best|better|good)|would|should)|what(?:'s|\s+is)\s+(?:best|better|good)|best\s+(?:one|for|option)|for\s+(?:summer|winter|hot|cold)|hot\s+sleeper|(?:gets?|sleeps?|feels?)\s+(?:hot|cold)|kaun\s*sa|konsa|kaunsi|konsi)\b/i

/** "any with stars?" narrows the search to something the filters do not cover. */
export function narrowsSearch(text: string): boolean {
  return /\b(?:any|anything|something|ones?|got)\s+(?:with|without|featuring)\b|\bembroider\w*|\bmatching\b/i.test(text)
}

/** Standard Australian mattress sizes (width × length, cm). */
const MATTRESSES: [number, number, string][] = [
  [92, 188, 'single'], [107, 203, 'king-single'], [138, 188, 'double'],
  [153, 203, 'queen'], [183, 203, 'king'], [203, 203, 'super-king'],
]

export function mattressSizeOf(text: string): string | null {
  const m = text.match(/\b(\d{2,3})\s*(?:cm)?\s*(?:x|×|\*|by)\s*(\d{3})\b/i)
  if (!m) return null
  const [w, l] = [Number(m[1]), Number(m[2])].sort((a, b) => a - b)
  const hit = MATTRESSES.find(([mw, ml]) => Math.abs(mw - w) <= 3 && Math.abs(ml - l) <= 3)
  return hit ? hit[2] : null
}

export function asksRecommendation(text: string): boolean {
  return RECOMMEND_RE.test(text)
}

/** Store questions that only look like product follow-ups because of "it" or "any". */
const STORE_QUESTION_RE =
  /\b(?:discounts?|coupons?|promo(?:tion)?s?(?:\s+codes?)?|vouchers?|sales?|(?:any|special|current|best)\s+(?:offers?|deals?)|deals?|clearance|black\s+friday|price\s*match|match\s+(?:that|the|this)\s+price|reviews?|ratings?|legit|genuine\s+(?:site|store|company)|trust\w*|located|location|pick\s*-?\s*up|pickup|(?:can|could)\s+i\s+collect|postage|dispatch\w*|courier|arrive|arrival|how\s+long|kab\s+(?:tak|aayega|milega)|paypal|zip\s*pay|\bzip\b|klarna|humm|layby|lay-by|instal+ments?|gift\s*cards?|warranty|guarantee|opening|abn|newsletter|scam)\b/i

/** "I'll think about it" ends the browsing for now. */
const HESITATES_RE =
  /\b(?:think\s+(?:about|over|it\s+over)|get\s+back\s+to\s+you|let\s+you\s+know|maybe\s+later|not\s+(?:right\s+)?now|not\s+today|check\s+with\s+my|ask\s+my|soch\s*(?:ke|kar|ta|ti|unga|ungi)|baad\s+me)\b/i

export function hesitates(text: string): boolean {
  return HESITATES_RE.test(text)
}

export function isStoreQuestion(text: string): boolean {
  return STORE_QUESTION_RE.test(text)
}

/** Homewares a bedding shopper may ask for. */
const OTHER_GOODS_RE =
  /\b(towels?|bath\s*mats?|curtains?|blinds|cushions?(?:\s+covers?)?|rugs?|carpets?|mattress(?:es)?(?=\s*(?:\?|$|for\s+sale))|mattress\s+(?:protectors?|toppers?)|toppers?|blankets?|throws?|table\s*(?:cloths?|runners?|linen)|sofa\s+covers?|pillows?(?![\s-]*(?:cases?|covers?|slips?))|quilts?\s+inserts?|doona\s+inserts?|electric\s+blankets?|furniture|lamps?|candles?)\b/i

export function otherGoodsAsked(text: string): string | null {
  const m = text.match(OTHER_GOODS_RE)
  if (!m) return null
  if (!/\b(?:sell|have|got|stock|carry|any|what\s+about|how\s+about|looking\s+for|need|want|show|buy|milega|hai|chahiye)\b|^\s*\w+\s*\??\s*$/i.test(text)) return null
  return m[1].toLowerCase()
}

const MORE_BUY_RE = new RegExp(
  [
    String.raw`\b(?:how|where)\s+(?:do|can|to|should|would)\s+(?:(?:i|we)\s+)?(?:place\s+(?:an?|the|my)\s+)?(?:order|pay|check\s*out|purchase)\b`,
    String.raw`\b(?:payment|pay|checkout|check\s*out|order(?:ing)?|purchase|buying)\s+link\b|\blink\s+(?:to|for)\s+(?:pay(?:ment)?|order(?:ing)?|buy(?:ing)?|check\s*out|purchas\w*)\b`,
    String.raw`\badd\s+(?:\S+\s+){0,6}?to\s+(?:my\s+|the\s+)?(?:cart|basket|bag)\b`,
    String.raw`\b(?:book|reserve|order|get)\s+(?:this|that|it)(?:\s+one)?\s+(?:for\s+me|now)\b|^\s*(?:please\s+)?(?:book|order)\s+(?:this|that|it)(?:\s+one)?(?:\s+please)?\s*[.!]*\s*$`,
    String.raw`\b(?:i|we)(?:'ll|\s+will|'d\s+like\s+to|\s+want\s+to|\s+wanna)\s+(?:just\s+)?(?:take|get|have|go\s+(?:with|for)|order)\s+(?:the\s+)?(?:first|second|third|fourth|last|1st|2nd|3rd|both|two|three|\d)\b`,
    String.raw`\b(?:i|we)(?:'ll|\s+will)\s+(?:go\s+(?:with|for)|have|get)\s+(?:this|that|it)\b(?!\s+(?:later|tomorrow|next|another))`,
    String.raw`\b(?:i|we)\s+(?:want|need|'d\s+like)\s+(?:to\s+(?:get|order|have)\s+)?(?:this|that)(?:\s+one)?\s*(?:please|pls|now)?\s*[.!]*\s*$`,
    String.raw`\b(?:can|could)\s+(?:i|we)\s+(?:buy|order|purchase)\s+(?:this|that|it|these|those|both|\d|two|three)\b(?![^.?!]*\b(?:in|with|by|before|on|later)\b)`,
    String.raw`\b(?:ready|want|like|going)\s+to\s+(?:pay|check\s*out)\b|\blet'?s\s+(?:buy|order|check\s*out)\b`,
    String.raw`\border\s+(?:kaise|kese|kaisay|karna|karni|kar\s*do|kardo|karenge|karunga|karungi)\b|\b(?:kaise|kese)\s+(?:order|buy|kharid\w*|khareed\w*|pay\w*|mangwa\w*)\b`,
    String.raw`\b(?:le\s*(?:lunga|lungi|loonga|loongi|lenge)|lena\s+hai|leni\s+hai|mangwa\w*\s+hai)\b|\b(?:ye|yeh|yahi|yah|wahi)\s*(?:wala|wali)?\s+(?:chahiye|de\s*do|dedo|pack\s+kar\w*)\s*[.!]*\s*$`,
  ].join('|'),
  'i',
)

export function extraBuyIntent(text: string): boolean {
  return MORE_BUY_RE.test(text)
}

const QUANTITY_WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6 }
const QUANTITY_RE =
  /\b(?:buy|order|purchase|take|get|need|want|have)\s+(\d{1,2}|two|three|four|five|six)\s*(?:x\b|of\b|sets?\b|pieces?\s+of\b|units?\b|more\b|$|[?.!])|\b(?:qty|quantity)\s*:?\s*(\d{1,2})\b|\b(\d{1,2})\s*(?:x|of\s+(?:these|those|this|them|the|it))\b/i

export function quantityOf(text: string): number | null {
  const m = text.match(QUANTITY_RE)
  if (!m) return null
  const raw = (m[1] ?? m[2] ?? m[3]).toLowerCase()
  const n = QUANTITY_WORDS[raw] ?? Number(raw)
  return n > 1 && n < 100 ? n : null
}

/** "What would the total be?", "how much for both?" */
export function asksTotal(text: string): boolean {
  return /\b(?:total|altogether|all\s+together|combined|how\s+much\s+(?:for|would)\s+(?:both|all|them|these|those|\d|two|three|four))\b|\b(?:kitna|kitne)\s+(?:total|hoga)\b/i.test(text) && !/\b(?:shipping|delivery|postage)\s+(?:cost|fee)/i.test(text)
}

/** Units per bed size in "2 queen and 1 king". */
export function quantitiesBySize(text: string): Record<string, number> {
  const out: Record<string, number> = {}
  const re = /\b(\d|one|two|three|four|five|six)\s*(?:x\s*)?(super[\s-]?king|king[\s-]?single|queen|king|double|single)\b/gi
  for (const m of text.matchAll(re)) {
    const raw = m[1].toLowerCase()
    const n = raw === 'one' ? 1 : (QUANTITY_WORDS[raw] ?? Number(raw))
    if (n > 0) out[m[2].toLowerCase().replace(/[\s-]/, '-')] = n
  }
  return out
}
