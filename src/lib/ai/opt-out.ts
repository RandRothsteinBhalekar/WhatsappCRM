/**
 * Detect promotional opt-out / opt-in and privacy-deletion requests in
 * inbound customer text. Pure: no DB, no side effects.
 */

export type OptOutIntent = 'opt_out' | 'opt_in' | 'delete_data' | null

const OPT_OUT_RE =
  /^\s*(?:stop(?:\s+(?:all|messages?|promotions?|promo|offers|marketing|spam|it|now))?|unsubscribe(?:\s+me)?|opt[\s-]?out|remove\s+me|messages?\s+band\s+karo|band\s+karo|no\s+more\s+(?:messages?|texts?|promotions?|offers|spam))\s*[!.]*\s*$/i

const MSG = String.raw`(?:messages?|msgs?|texts?|promotions?|promos?|offers?|ads?|advertis\w+|marketing|spam|notifications?|follow[\s-]?ups?|reminders?|whatsapps?)`
const FILL = String.raw`(?:(?:any|more|these|those|this|such|your|the|all|further|promotional|marketing|sales)\s+)*`
/** Longer ways of saying STOP. Each needs a messaging word, so "stop showing me blue" passes. */
const OPT_OUT_PHRASE_RE = new RegExp(
  [
    String.raw`\bunsubscribe\b|\bopt(?:\s+me)?[\s-]?out\b`,
    String.raw`\bstop\s+(?:sending|texting|messaging|contacting|spamming|bothering|harassing)\s+(?:me|us)\b(?![^.?!]*\b(?:blue|red|pink|green|white|black|grey|gray|photos?|pics?|pictures?|images?|designs?|links?|sheets?|sets?|quilt|the\s+same|same|wrong)\b)`,
    String.raw`\bstop\s+(?:sending\s+(?:(?:me|us)\s+)?)?${FILL}${MSG}\b`,
    String.raw`\b(?:don'?t|do\s+not|dont|never)\s+(?:ever\s+)?(?:contact|message|msg|text|spam|whatsapp)\s+(?:me|us)\b(?!\s+(?:until|till|before|after|during|on|at)\b)`,
    String.raw`\b(?:don'?t|do\s+not|dont)\s+(?:want|wish)\s+(?:to\s+(?:receive|get)\s+)?${FILL}(?:messages?|msgs?|texts?|promotions?|spam|marketing)\b`,
    String.raw`\b(?:don'?t|do\s+not|dont)\s+send\s+(?:me\s+)?(?:any\s+)?(?:more\s+)?(?:promotional\s+|marketing\s+)?(?:messages?|msgs?|texts?|promotions?|spam)\b`,
    String.raw`\b(?:remove|take|delete)\s+(?:me|my\s+number)\s+(?:off|from)\s+(?:your|the|this)?\s*(?:mailing\s+|contact\s+|broadcast\s+|marketing\s+)?list\b`,
    String.raw`\b(?:messages?|msg|massage)\s+(?:mat|na|nahi)\s+(?:bhej\w*|kar\w*|karo)\b|\b(?:messages?|msg)\s+(?:bhejna\s+)?band\s+kar\w*`,
  ].join('|'),
  'i',
)

const OPT_IN_RE =
  /^\s*(?:start|subscribe|opt[\s-]?in|resume\s+messages?)\s*[!.]*\s*$/i

const DELETE_DATA_RE =
  /\b(?:delete\s+(?:all\s+)?(?:my\s+)?(?:personal\s+)?(?:data|account|info(?:rmation)?|details)|forget\s+me|erase\s+(?:my\s+)?data|remove\s+my\s+(?:data|info(?:rmation)?|details))\b/i

/**
 * Classify a customer message for promotional opt-out / opt-in / deletion.
 * Opt-out and opt-in only match short standalone messages so "stop showing
 * me blue" is not treated as unsubscribe.
 */
export function detectOptOutIntent(text: string): OptOutIntent {
  const trimmed = (text ?? '').trim().replace(/[‘’]/g, "'")
  if (!trimmed) return null
  if (DELETE_DATA_RE.test(trimmed)) return 'delete_data'
  const bare = trimmed
    .replace(/^(?:please|pls|plz|kindly)[\s,]+/i, '')
    .replace(/[\s,]*(?:please|pls|plz|thanks|thank\s+you)[\s!.]*$/i, '')
  if (OPT_OUT_RE.test(bare)) return 'opt_out'
  if (trimmed.length <= 160 && OPT_OUT_PHRASE_RE.test(trimmed)) return 'opt_out'
  if (OPT_IN_RE.test(trimmed)) return 'opt_in'
  return null
}

export const OPT_OUT_CONFIRM =
  "Understood — we've stopped promotional messages for this number. You can still message us here about orders anytime. Reply START if you'd like promotions again."

export const OPT_IN_CONFIRM =
  "You're subscribed to promotions again. Thanks! 😊"

export const DELETE_DATA_HANDOFF_NOTE =
  'Customer requested deletion of their data. Do not claim deletion — a staff member must complete the privacy workflow.'
