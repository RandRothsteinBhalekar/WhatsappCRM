import type { SupabaseClient } from '@/lib/db/supabase-types'
import { productUrls } from '@/lib/woocommerce/reply-guard'
import { buttonContextText } from '@/lib/woocommerce/buy-button'
import type { ChatMessage } from './types'
import { formatQuoteLine } from '@/lib/woocommerce/photo-match-line'
import { aiContextMessageLimit } from './defaults'

interface DbMessage {
  id?: string
  sender_type: 'customer' | 'agent' | 'bot'
  content_type: string
  content_text: string | null
  reply_to_message_id?: string | null
  interactive_payload?: unknown
  created_at?: string | Date | null
}

/** A longer silence starts a new conversation. */
export const SESSION_GAP_MS = 3 * 24 * 60 * 60 * 1000

function timeOf(m: { created_at?: string | Date | null }): number | null {
  if (!m.created_at) return null
  const t = new Date(m.created_at).getTime()
  return Number.isFinite(t) ? t : null
}

/** Newest-first rows up to the first long gap. */
function currentSession<T extends { created_at?: string | Date | null }>(rows: T[]): T[] {
  for (let i = 1; i < rows.length; i++) {
    const newer = timeOf(rows[i - 1])
    const older = timeOf(rows[i])
    if (newer != null && older != null && newer - older > SESSION_GAP_MS) return rows.slice(0, i)
  }
  return rows
}

/** Body and destination of a sent link button (Buy now), or null. */
function linkButton(m: Pick<DbMessage, 'content_text' | 'interactive_payload'>): {
  body: string
  label: string
  url: string
} | null {
  let payload = m.interactive_payload
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch {
      return null
    }
  }
  const p = payload as { kind?: unknown; body?: unknown; display_text?: unknown; url?: unknown } | null
  if (!p || p.kind !== 'cta_url' || typeof p.url !== 'string') return null
  const body = (m.content_text || (typeof p.body === 'string' ? p.body : '')).trim()
  if (!body) return null
  return { body, label: typeof p.display_text === 'string' ? p.display_text : 'Buy now', url: p.url }
}

/** Put the link first so trimming a long quote keeps the product id. */
function quoteSource(m: Pick<DbMessage, 'content_text' | 'interactive_payload'>): string | null {
  const button = linkButton(m)
  return button ? `${button.url} ${button.body}` : m.content_text
}

/** Longest quoted parent we pass to the model. Keeps product names, drops essays. */
const QUOTE_MAX_CHARS = 200

/** Content types that can carry usable text for the LLM (captions,
 *  Whisper transcripts, vision descriptions). */
const CONTEXT_CONTENT_TYPES = ['text', 'audio', 'image', 'interactive'] as const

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
    .select('id, sender_type, content_type, content_text, reply_to_message_id, interactive_payload, created_at')
    .eq('conversation_id', conversationId)
    .in('content_type', [...CONTEXT_CONTENT_TYPES])
    .order('created_at', { ascending: false })
    .limit(Math.max(limit * 2, limit))

  if (error) throw error

  const fetched = (data ?? []) as DbMessage[]
  const usable = fetched
    .filter((m) =>
      // Of the interactive messages, only link buttons we sent are history.
      m.content_type === 'interactive'
        ? m.sender_type !== 'customer' && linkButton(m) != null
        : m.content_text && m.content_text.trim() && !/^\[Unsupported message type:/.test(m.content_text),
    )
    .slice(0, limit)
  const rows = currentSession(usable).reverse()
  const quotes = await loadQuotedParents(db, conversationId, rows, fetched)

  return rows.map((m) => {
    const button = m.content_type === 'interactive' ? linkButton(m) : null
    const content = button
      ? buttonContextText(button.body, button.label, button.url)
      : m.content_text!.trim()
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
  for (const m of fetched) if (m.id) known.set(m.id, quoteSource(m))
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
        .select('id, content_text, interactive_payload')
        .eq('conversation_id', conversationId)
        .in('id', missing)
      if (!error) {
        for (const row of (data ?? []) as (Pick<DbMessage, 'content_text' | 'interactive_payload'> & { id: string })[]) {
          const text = cleanQuote(quoteSource(row))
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
      .select('content_text, created_at')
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
    for (const row of (data ?? []) as { content_text: string | null; created_at?: string | Date | null }[]) {
      const at = timeOf(row)
      if (at != null && Date.now() - at > SESSION_GAP_MS) break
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
