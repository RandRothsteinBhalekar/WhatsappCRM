import type { SupabaseClient } from '@/lib/db/supabase-types'
import { productUrls } from '@/lib/woocommerce/reply-guard'
import type { ChatMessage } from './types'
import { formatQuoteLine } from '@/lib/woocommerce/photo-match-line'
import { aiContextMessageLimit } from './defaults'

interface DbMessage {
  id?: string
  sender_type: 'customer' | 'agent' | 'bot'
  content_type: string
  content_text: string | null
  reply_to_message_id?: string | null
}

/** Longest quoted parent we pass to the model. Keeps product names, drops essays. */
const QUOTE_MAX_CHARS = 200

/** Content types that can carry usable text for the LLM (captions,
 *  Whisper transcripts, vision descriptions). */
const CONTEXT_CONTENT_TYPES = ['text', 'audio', 'image'] as const

/**
 * Fetch the last N messages with usable text and map them to the
 * provider-neutral chat shape. Customer messages become `user`; agent
 * and bot messages become `assistant`. Includes audio/image rows when
 * they have a transcript or vision description in `content_text`.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent customer message lands last.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
): Promise<ChatMessage[]> {
  // Over-fetch slightly so filtering empty media rows still fills the window.
  const { data, error } = await db
    .from('messages')
    .select('id, sender_type, content_type, content_text, reply_to_message_id')
    .eq('conversation_id', conversationId)
    .in('content_type', [...CONTEXT_CONTENT_TYPES])
    .order('created_at', { ascending: false })
    .limit(Math.max(limit * 2, limit))

  if (error) throw error

  const fetched = (data ?? []) as DbMessage[]
  const rows = fetched
    .filter((m) => m.content_text && m.content_text.trim())
    .slice(0, limit)
    .reverse()
  const quotes = await loadQuotedParents(db, conversationId, rows, fetched)

  return rows.map((m) => {
    const content = m.content_text!.trim()
    const quote =
      m.sender_type === 'customer' && m.reply_to_message_id
        ? quotes.get(m.reply_to_message_id)
        : undefined
    return {
      role: m.sender_type === 'customer' ? 'user' : 'assistant',
      // A swipe-reply names the product the customer means ("in similar
      // pattern…"). Without it the model cannot tell which product is meant.
      content: quote ? `${formatQuoteLine(quote)}\n${content}` : content,
    }
  })
}

/**
 * Text of the messages that customer rows quote (WhatsApp swipe-reply).
 * Parents usually sit inside the fetched window; older ones get one extra
 * lookup. Fail-soft: a failed lookup just means no quote line, never a
 * failed reply.
 */
async function loadQuotedParents(
  db: SupabaseClient,
  conversationId: string,
  rows: DbMessage[],
  fetched: DbMessage[],
): Promise<Map<string, string>> {
  const wanted = new Set<string>()
  for (const m of rows) {
    if (m.sender_type === 'customer' && m.reply_to_message_id) wanted.add(m.reply_to_message_id)
  }
  const quotes = new Map<string, string>()
  if (wanted.size === 0) return quotes

  const known = new Map<string, string | null>()
  for (const m of fetched) if (m.id) known.set(m.id, m.content_text)
  const missing: string[] = []
  for (const id of wanted) {
    if (known.has(id)) {
      const text = cleanQuote(known.get(id))
      if (text) quotes.set(id, text)
    } else {
      missing.push(id)
    }
  }

  if (missing.length > 0) {
    try {
      const { data, error } = await db
        .from('messages')
        .select('id, content_text')
        .eq('conversation_id', conversationId)
        .in('id', missing)
      if (!error) {
        for (const row of (data ?? []) as { id: string; content_text: string | null }[]) {
          const text = cleanQuote(row.content_text)
          if (text) quotes.set(row.id, text)
        }
      }
    } catch (err) {
      console.warn('[ai context] quoted-message lookup failed (continuing):', err)
    }
  }
  return quotes
}

function cleanQuote(text: string | null | undefined): string | null {
  const collapsed = (text ?? '').replace(/\s+/g, ' ').replace(/"/g, "'").trim()
  if (!collapsed) return null
  return collapsed.length <= QUOTE_MAX_CHARS
    ? collapsed
    : `${collapsed.slice(0, QUOTE_MAX_CHARS - 1).trimEnd()}…`
}

/**
 * Permalinks already sent as product photos (image captions) in this chat.
 * Used so finalize never re-sends the same picture.
 */
export async function loadSentPhotoUrls(
  db: SupabaseClient,
  conversationId: string,
): Promise<string[]> {
  try {
    const { data, error } = await db
      .from('messages')
      .select('content_text')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'bot')
      .eq('content_type', 'image')
      .order('created_at', { ascending: false })
      .limit(80)
    if (error) {
      console.warn('[ai context] loadSentPhotoUrls failed:', error)
      return []
    }
    const urls: string[] = []
    const seen = new Set<string>()
    for (const row of (data ?? []) as { content_text: string | null }[]) {
      for (const url of productUrls(row.content_text ?? '')) {
        if (seen.has(url)) continue
        seen.add(url)
        urls.push(url)
      }
    }
    return urls
  } catch (err) {
    console.warn('[ai context] loadSentPhotoUrls failed:', err)
    return []
  }
}
