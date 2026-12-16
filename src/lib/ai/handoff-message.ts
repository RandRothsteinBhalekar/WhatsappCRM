import { latestUserMessage } from './query'
import type { ChatMessage } from './types'

const ASKS_HUMAN_RE =
  /\b(?:human|person|agent|someone|somebody|staff|manager|call\s+me|speak|talk|insaan|kisi\s+se\s+baat|baat\s+karni)\b/i
const COMPLAINT_RE =
  /\b(?:torn|damaged|defect(?:ive)?|broken|wrong\s+item|faded|thread\s+coming|complaint|refund|return|exchange|nikal gaya|ghatiya)\b/i
const TRACKING_RE =
  /\b(?:where(?:'s|\s+is)|track(?:ing)?|status|order\s+(?:number|#))\b/i
const PRIVACY_RE =
  /\b(?:delete\s+(?:my\s+)?(?:data|account|info)|forget\s+me|remove\s+my\s+(?:data|info))\b/i
const TEAM_ONLY_RE =
  /\b(?:wholesale|bulk|trade\s+(?:price|pricing|account)|resell(?:er|ers|ing)?|custom(?:[\s-]?(?:made|sized?|sizes|orders?))?|made[\s-]to[\s-](?:order|measure)|round\s+bed|monogram\w*|embroider\w*|personali[sz]\w*)\b/i
const QUOTE_PREFIX_RE = /^\[Customer replied to: "[^"\n]*"\]\s*/i
const HAS_ORDER_REF_RE = /\border\b[^.?!\n]{0,24}\d{3,}|\b\d{3,}\b[^.?!\n]{0,16}\border\b|^\s*(?:order\s*)?#?\d{3,}\s*$/i
const INSISTS_RE = /\b(?:again|third time|nobody|still waiting)\b/i

function customerText(content: string): string {
  return content.replace(QUOTE_PREFIX_RE, '')
}

function isComplaintOrTracking(text: string): boolean {
  return COMPLAINT_RE.test(text) || TRACKING_RE.test(text)
}

/**
 * Pause the bot only when a person has to take the thread: they asked for
 * one, it's a bulk or custom order, or a complaint/tracking request is ready
 * (order number given, or they are insisting). A missing policy detail is not
 * enough.
 */
export function mustHandOff(messages: ChatMessage[]): boolean {
  if (asksForTeamOnly(messages)) return true
  const last = customerText(latestUserMessage(messages))
  if (ASKS_HUMAN_RE.test(last) || PRIVACY_RE.test(last)) return true
  const earlierComplaint = messages.some(
    (message) => message.role === 'user' && isComplaintOrTracking(customerText(message.content)) && message.content !== latestUserMessage(messages),
  )
  if (isComplaintOrTracking(last) && (HAS_ORDER_REF_RE.test(last) || INSISTS_RE.test(last))) return true
  if (earlierComplaint && HAS_ORDER_REF_RE.test(last)) return true
  return false
}

/** Bulk, trade and custom-made requests: pricing and feasibility are the team's call. */
export function asksForTeamOnly(messages: ChatMessage[]): boolean {
  return TEAM_ONLY_RE.test(latestUserMessage(messages))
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
  if (PRIVACY_RE.test(last) || /privacy|deletion/i.test(reason)) {
    return "I've passed your privacy request to our team — someone will follow up here shortly."
  }
  if (TEAM_ONLY_RE.test(last)) {
    return "Bulk and custom orders are handled by our team — I've passed your message on and someone will reply here shortly. 😊"
  }
  // "Of course!" answers a request for a person, not a question the bot could not answer.
  if (ASKS_HUMAN_RE.test(last) || /human/i.test(reason)) {
    return "Of course! I've asked someone from our team to assist you — they'll reply here shortly. 😊"
  }
  if (COMPLAINT_RE.test(last) || /complaint|damage/i.test(reason)) {
    return "I'm sorry about this. I've passed the details to our team and someone will follow up here shortly."
  }
  if (TRACKING_RE.test(last) || /track|order|return/i.test(reason)) {
    return "I've passed this to our team so they can check your order — someone will reply here shortly."
  }
  return "I've passed this to our team — someone will reply here shortly."
}
