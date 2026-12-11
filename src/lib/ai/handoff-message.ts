import { latestUserMessage } from './query'
import type { ChatMessage } from './types'

const ASKS_HUMAN_RE =
  /\b(?:human|person|agent|someone|somebody|staff|manager|call\s+me|speak|talk)\b/i
const COMPLAINT_RE =
  /\b(?:torn|damaged|defect(?:ive)?|broken|wrong\s+item|faded|thread\s+coming|complaint|refund|return|exchange)\b/i
const TRACKING_RE =
  /\b(?:where(?:'s|\s+is)|track(?:ing)?|status|order\s+(?:number|#))\b/i
const PRIVACY_RE =
  /\b(?:delete\s+(?:my\s+)?(?:data|account|info)|forget\s+me|remove\s+my\s+(?:data|info))\b/i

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
  if (ASKS_HUMAN_RE.test(last) || reason === 'model' || /human/i.test(reason)) {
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
