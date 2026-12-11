/**
 * Detect promotional opt-out / opt-in and privacy-deletion requests in
 * inbound customer text. Pure: no DB, no side effects.
 */

export type OptOutIntent = 'opt_out' | 'opt_in' | 'delete_data' | null

const OPT_OUT_RE =
  /^\s*(?:stop(?:\s+messages?)?|unsubscribe|opt[\s-]?out|don'?t\s+contact\s+me|do\s+not\s+contact\s+me|remove\s+me|messages?\s+band\s+karo|band\s+karo|no\s+more\s+messages?)\s*[!.]*\s*$/i

const OPT_IN_RE =
  /^\s*(?:start|subscribe|opt[\s-]?in|resume\s+messages?)\s*[!.]*\s*$/i

const DELETE_DATA_RE =
  /\b(?:delete\s+(?:my\s+)?(?:data|account|info(?:rmation)?|details)|forget\s+me|erase\s+(?:my\s+)?data|remove\s+my\s+(?:data|info(?:rmation)?|details))\b/i

/**
 * Classify a customer message for promotional opt-out / opt-in / deletion.
 * Opt-out and opt-in only match short standalone messages so "stop showing
 * me blue" is not treated as unsubscribe.
 */
export function detectOptOutIntent(text: string): OptOutIntent {
  const trimmed = (text ?? '').trim()
  if (!trimmed) return null
  if (DELETE_DATA_RE.test(trimmed)) return 'delete_data'
  if (OPT_OUT_RE.test(trimmed)) return 'opt_out'
  if (OPT_IN_RE.test(trimmed)) return 'opt_in'
  return null
}

export const OPT_OUT_CONFIRM =
  "Understood — we've stopped promotional messages for this number. You can still message us here about orders anytime. Reply START if you'd like promotions again."

export const OPT_IN_CONFIRM =
  "You're subscribed to promotions again. Thanks! 😊"

export const DELETE_DATA_HANDOFF_NOTE =
  'Customer requested deletion of their data. Do not claim deletion — a staff member must complete the privacy workflow.'
