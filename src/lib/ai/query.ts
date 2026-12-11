import { QUOTE_LINE_PREFIX_RE } from '@/lib/woocommerce/photo-match-line'
import type { ChatMessage } from './types'

/**
 * The text to retrieve knowledge against: the most recent customer
 * (`user`) turn in the conversation context. Falls back to the last
 * message of any role, then empty string. Shared by the draft route and
 * the auto-reply bot so both query the knowledge base the same way.
 */
export function latestUserMessage(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i].content
  }
  return messages.length > 0 ? messages[messages.length - 1].content : ''
}

const RECENT_CUSTOMER_TURNS = 6
const MAX_TURN_CHARS = 300
/** Photo turns carry a vision sentence after the caption. Keep that sentence. */
const PHOTO_TURN_CHARS = 1500
const PHOTO_TURN_RE = /Customer sent a product photo|\[Photo looks like:/i
const GREETING_ONLY_RE =
  /^\s*(?:hi+|hello|hey+|hiya|good\s+(?:morning|afternoon|evening|day)|namaste|yo|g'?day|anyone\s+there|hello\?+)[\s!?.🙏👋]*$/i

/**
 * The last few customer turns, oldest first, so the product planner can
 * merge size / colour / budget stated earlier in the thread (latest wins)
 * instead of seeing only a "send me the link" line.
 *
 * When the customer sent a product photo that never got an assistant reply
 * and then followed up with "Hi" / "Hello", drop the trailing greeting-only
 * pings so the planner still answers the unanswered photo.
 */
export function recentCustomerTurns(messages: ChatMessage[]): string[] {
  let end = messages.length - 1
  if (end >= 0 && messages[end].role === 'user' && GREETING_ONLY_RE.test(messages[end].content)) {
    let probe = end
    while (probe >= 0 && messages[probe].role === 'user' && GREETING_ONLY_RE.test(messages[probe].content)) {
      probe--
    }
    if (probe >= 0 && messages[probe].role === 'user' && PHOTO_TURN_RE.test(messages[probe].content)) {
      end = probe
    }
  }

  const turns: string[] = []
  for (let i = end; i >= 0 && turns.length < RECENT_CUSTOMER_TURNS; i--) {
    const content = messages[i].role === 'user' ? messages[i].content.trim() : ''
    if (content) {
      const limit = PHOTO_TURN_RE.test(content) ? PHOTO_TURN_CHARS : MAX_TURN_CHARS
      turns.push(clampTurn(content, limit))
    }
  }
  return turns.reverse()
}

/**
 * Cut a turn to `limit` characters without losing its quote line. The quote
 * names the product the customer means, so it must survive the cut.
 */
function clampTurn(content: string, limit: number): string {
  const quoteLine = content.match(QUOTE_LINE_PREFIX_RE)?.[0]
  if (!quoteLine) return content.slice(0, limit)
  const rest = content.slice(quoteLine.length)
  return quoteLine + rest.slice(0, Math.max(0, limit - quoteLine.length))
}

const LINK_IN_TEXT_RE = /https?:\/\/[^\s"'<>()]+/gi

/**
 * Links in the assistant messages sent since the customer's previous turn,
 * i.e. what the bot showed for the question the customer is now answering
 * about ("same colour, different pattern" with no swipe-reply). Image
 * captions carry their link too. Callers match these against the catalogue.
 */
export function lastBotTurnProductUrls(messages: ChatMessage[]): string[] {
  let end = messages.length - 1
  while (end >= 0 && messages[end].role !== 'user') end--
  const urls = new Set<string>()
  for (let i = end - 1; i >= 0 && messages[i].role !== 'user'; i--) {
    if (messages[i].role !== 'assistant') continue
    for (const match of messages[i].content.match(LINK_IN_TEXT_RE) ?? []) {
      urls.add(match.replace(/[.,;:!?]+$/, ''))
    }
  }
  return [...urls]
}

/** The most recent assistant turn, or null. */
export function previousAssistantMessage(messages: ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') return messages[i].content
  }
  return null
}

/** Every assistant turn in the context window, oldest first. */
export function previousAssistantMessages(messages: ChatMessage[]): string[] {
  return messages.filter((m) => m.role === 'assistant').map((m) => m.content)
}

/**
 * Every product URL the bot has already shared in this conversation
 * (text replies and image captions). Used to rotate browse results and
 * to avoid re-attaching the same photo.
 */
export function productUrlsInMessages(messages: ChatMessage[]): string[] {
  const urls = new Set<string>()
  for (const m of messages) {
    if (m.role !== 'assistant') continue
    for (const match of m.content.match(LINK_IN_TEXT_RE) ?? []) {
      urls.add(match.replace(/[.,;:!?]+$/, ''))
    }
  }
  return [...urls]
}
