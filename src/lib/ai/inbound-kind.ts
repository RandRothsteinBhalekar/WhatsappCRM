/** How auto-reply should treat an inbound WhatsApp message. Pure. */

export type InboundHandling =
  | { kind: 'reply' }
  /** Nothing to answer: a sticker, a reaction, a system notice. */
  | { kind: 'ignore' }
  /** The bot cannot read it, so it says so instead of answering an older message. */
  | { kind: 'unreadable'; text: string }

const UNREADABLE: Record<string, string> = {
  audio: "Sorry, I couldn't make out that voice note. Could you type your message instead?",
  image: "Sorry, I couldn't open that photo. Could you send it again or tell me what you're looking for?",
  video: "Thanks for the video! I can't watch videos here. Could you send a photo or type what you're looking for?",
  document: "Thanks, we've received your file. If you need help with it, ask to speak to our team and someone will take a look.",
  location: 'Thanks for sharing your location. How can I help? If you need our team, just ask to speak to someone.',
}

export function inboundHandling(type: string, text: string | null | undefined): InboundHandling {
  const hasText = !!text?.trim()
  if (type === 'text') return hasText ? { kind: 'reply' } : { kind: 'ignore' }
  if ((type === 'audio' || type === 'image') && hasText) return { kind: 'reply' }
  const canned = UNREADABLE[type]
  return canned ? { kind: 'unreadable', text: canned } : { kind: 'ignore' }
}

/** Whether a stored customer row will get its own answer. Unreadable media does not count, so it never swallows the question sent just before it. */
export function rowGetsReply(row: { content_type?: string | null; content_text?: string | null; media_type?: string | null }): boolean {
  if (!row.content_type) return true
  if (row.content_type === 'interactive' || row.content_type === 'template') return false
  if (/^\[Unsupported message type:/.test(row.content_text ?? '')) return false
  if (!['text', 'audio', 'image'].includes(row.content_type)) return false
  return !!row.content_text?.trim()
}
