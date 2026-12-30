import {
  asksForHuman,
  customerWords,
  hasCheckoutTrouble,
  hasOrderRef,
  isComplaint,
  isHinglish,
  isSupportIssue,
  isTracking,
} from './customer-intent'
import { latestUserMessage } from './query'
import type { ChatMessage } from './types'

const PRIVACY_RE =
  /\b(?:delete\s+(?:all\s+)?(?:my\s+)?(?:personal\s+)?(?:data|account|info(?:rmation)?|details)|forget\s+me|remove\s+my\s+(?:data|info(?:rmation)?|details)|erase\s+(?:my\s+)?data)\b/i
const TEAM_ONLY_RE =
  /\b(?:wholesale|bulk|trade\s+(?:price|pricing|account|discount)|resell(?:er|ers|ing)?|moq|custom(?:[\s-]?(?:made|sized?|sizes|orders?|design|fit))?|customi[sz]\w*|made[\s-]to[\s-](?:order|measure)|round\s+bed|monogram\w*|personali[sz]\w*|embroider\s+(?:my|our|a|the|it|them|name|initials)|(?:my|our)\s+(?:name|initials|logo)\s+(?:embroidered|printed))\b/i
/** "50 queen sets" is a trade order even without the word bulk. */
const LARGE_QUANTITY_RE =
  /\b(?:[2-9]\d|\d{3})\s*(?:x\s*)?(?:(?:super\s+king|king\s+single|king|queen|double|single)\s+)?(?:size\s+)?(?:bed\s*)?(?:sheet\s+sets?|sheets|bedsheets|sets|quilt\s+covers?|comforters|units)\b/i
const INSISTS_RE =
  /\b(?:again|second time|third time|fourth time|nobody|no\s*one|still waiting|still no|still haven'?t|days now|weeks now|for (?:days|weeks)|kitni baar|baar baar)\b/i
const PHOTO_TURN_RE = /Customer sent a product photo|\[Photo looks like:/i
const BOT_ASKED_REF_RE = /\border\s*(?:number|no\b|id|#)|ऑर्डर\s*नंबर/i
/** How many earlier customer messages keep a support issue open. */
const ISSUE_LOOKBACK = 4

function userTurns(messages: ChatMessage[]): string[] {
  return messages.filter((m) => m.role === 'user').map((m) => m.content)
}

/** The open support issue from the customer's recent messages, if any. */
export function openSupportIssue(messages: ChatMessage[]): 'complaint' | 'tracking' | null {
  const recent = userTurns(messages).slice(-ISSUE_LOOKBACK).reverse()
  for (const turn of recent) {
    if (isComplaint(turn)) return 'complaint'
    if (isTracking(turn)) return 'tracking'
  }
  return null
}

function botAskedForRef(messages: ChatMessage[]): boolean {
  return messages
    .filter((m) => m.role === 'assistant')
    .slice(-3)
    .some((m) => BOT_ASKED_REF_RE.test(m.content))
}

/**
 * The latest message finishes a support request: the issue is known and the
 * order number is there, or the customer is chasing. Nothing is left for the
 * bot to ask, so the team takes over.
 */
export function supportIssueReady(messages: ChatMessage[]): boolean {
  const turns = userTurns(messages)
  const last = turns[turns.length - 1]
  if (!last) return false
  const earlier = turns.slice(0, -1).slice(-ISSUE_LOOKBACK)
  const now = isSupportIssue(last)
  const before = earlier.some(isSupportIssue)
  const asked = botAskedForRef(messages)
  if (now && (hasOrderRef(last) || INSISTS_RE.test(customerWords(last)))) return true
  if ((now || before || asked) && hasOrderRef(last, before || asked)) return true
  // The number came first and the photo or details followed.
  const refGiven = earlier.some((t) => hasOrderRef(t, before || asked))
  if (refGiven && (now || (before && PHOTO_TURN_RE.test(last)))) return true
  return false
}

/**
 * Pause the bot only when a person has to take the thread: they asked for
 * one, it's a bulk or custom order, checkout is failing, or a
 * complaint/tracking request is ready. A missing policy detail is not enough.
 */
export function mustHandOff(messages: ChatMessage[]): boolean {
  if (asksForTeamOnly(messages)) return true
  const last = latestUserMessage(messages)
  if (asksForHuman(last) || PRIVACY_RE.test(customerWords(last))) return true
  if (acceptsHandoffOffer(messages)) return true
  if (hasCheckoutTrouble(last)) return true
  if (supportIssueReady(messages)) return true
  // Older phrasings the model may treat as ready ("refund for order 1234").
  const words = customerWords(last)
  return /\b(?:refund|return|exchange|track(?:ing)?)\b/i.test(words) && hasOrderRef(last)
}

/** "yes" to "Would you like me to connect you with our team?" */
export function acceptsHandoffOffer(messages: ChatMessage[]): boolean {
  const last = messages[messages.length - 1]
  const offer = messages[messages.length - 2]
  if (last?.role !== 'user' || offer?.role !== 'assistant') return false
  if (!/^\s*(?:yes|yeah|yep|yup|sure|ok(?:ay)?|please|haan?|ji)(?:[\s,]+(?:please|pls|sure|thanks|do\s+that))*[\s!.]*$/i.test(last.content)) return false
  return /\b(?:would\s+you\s+like|want|shall\s+i|like)\b[^.?!]*\b(?:connect|put\s+you\s+through|transfer|speak|talk|chat)\b[^.?!]*(?:\b(?:team|someone|staff|person|human|agent)\b|\bconnect\s+you\b)[^.?!]*\?/i.test(offer.content) && !/\bor\b[^.?!]*\?/i.test(offer.content)
}

/** Bulk, trade and custom-made requests: pricing and feasibility are the team's call. */
export function asksForTeamOnly(messages: ChatMessage[]): boolean {
  const words = customerWords(latestUserMessage(messages))
  return TEAM_ONLY_RE.test(words) || LARGE_QUANTITY_RE.test(words)
}

/**
 * Short customer-facing confirmation after a successful handoff pause.
 * Empty string when there is nothing useful to say (caller skips the send).
 */
export function handoffCustomerMessage(
  reason: string,
  messages: ChatMessage[],
): string {
  const last = latestUserMessage(messages)
  const words = customerWords(last)
  const hinglish = isHinglish(userTurns(messages).slice(-3).join(' '))
  if (PRIVACY_RE.test(words) || /privacy|deletion/i.test(reason)) {
    return "I've passed your privacy request to our team — someone will follow up here shortly."
  }
  if (asksForTeamOnly(messages)) {
    return "Bulk and custom orders are handled by our team — I've passed your message on and someone will reply here shortly. 😊"
  }
  // "Of course!" answers a request for a person, not a question the bot could not answer.
  if (asksForHuman(last) || acceptsHandoffOffer(messages) || /human/i.test(reason)) {
    return hinglish
      ? 'Zaroor! Maine hamari team ko bata diya hai — koi aapko yahin jaldi reply karega. 😊'
      : "Of course! I've asked someone from our team to assist you — they'll reply here shortly. 😊"
  }
  if (hasCheckoutTrouble(last)) {
    return "Sorry about the trouble. I've passed this to our team so they can help you finish your order — someone will reply here shortly."
  }
  const issue = openSupportIssue(messages)
  if (issue === 'complaint' || /complaint|damage/i.test(reason)) {
    return hinglish
      ? 'Iske liye maafi chahte hain. Maine aapki details hamari team ko de di hain — koi aapko yahin jaldi reply karega.'
      : "I'm sorry about this. I've passed the details to our team and someone will follow up here shortly."
  }
  if (issue === 'tracking' || /track|order|return/i.test(reason)) {
    return hinglish
      ? 'Maine aapka order check karne ke liye hamari team ko bata diya hai — koi aapko yahin jaldi reply karega.'
      : "I've passed this to our team so they can check your order — someone will reply here shortly."
  }
  return "I've passed this to our team — someone will reply here shortly."
}
