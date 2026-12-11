import fs from 'node:fs/promises'
import path from 'node:path'
import type { SupabaseClient } from '@/lib/db/supabase-types'

/**
 * Clear chat history without touching contacts.
 *
 * Deleting a conversation cascades its messages, reactions and
 * notifications (migrations 001/009/027). The contact, tags, deals and
 * phone number stay, so the next inbound WhatsApp message opens a fresh
 * conversation for the same person.
 *
 * Chat photos are files under `MEDIA_ROOT/chat-media/account-<id>/`.
 * They are removed only when nothing else still points at them: another
 * message, a template header, a flow node, an automation step or a quick
 * reply. A file that a flow or template still uses is kept on disk.
 *
 * Order matters: rows are deleted first and files second. If the row
 * delete fails, the photos are still there and the chat still reads
 * correctly. A failed file unlink only leaves an orphan file behind.
 */

const CHAT_BUCKET = 'chat-media'
const CHUNK = 200
const DAY_MS = 24 * 60 * 60 * 1000

export interface PurgeCounts {
  conversations: number
  messages: number
  /** Chat-media files removed (or that would be removed on a dry run). */
  files: number
  /** Chat-media files still referenced elsewhere, so left on disk. */
  keptFiles: number
  /** Conversations left alone because a flow is waiting on the customer. */
  skippedActive: number
}

export interface PurgeOptions {
  accountId: string
  /** Only these conversations. Ids outside the account are ignored. */
  conversationIds?: string[]
  /** Only conversations idle since before this instant (ISO string). */
  idleBefore?: string
  /** Report the counts and delete nothing. */
  dryRun?: boolean
}

export interface PurgeResult extends PurgeCounts {
  dryRun: boolean
}

/**
 * Object path under the `chat-media` bucket for a stored `media_url`
 * (`account-<id>/inbound/...`), or null when the URL is not a local chat
 * photo of this account. Meta proxy URLs, avatars and flow media return null.
 */
export function chatMediaObjectPath(
  mediaUrl: string | null | undefined,
  accountId: string,
): string | null {
  if (!mediaUrl) return null
  let pathname = mediaUrl.trim()
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname
    } catch {
      return null
    }
  }
  const prefix = `/api/media/${CHAT_BUCKET}/`
  if (!pathname.startsWith(prefix)) return null
  let segments: string[]
  try {
    segments = pathname.slice(prefix.length).split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return null
  }
  if (segments.some((s) => s === '..' || s === '.' || s.includes('\\'))) return null
  const object = segments.join('/')
  if (!object.startsWith(`account-${accountId}/`)) return null
  return object
}

function mediaRoot(): string {
  return process.env.MEDIA_ROOT || path.join(process.cwd(), 'data', 'media')
}

function chunks<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

interface ConversationRow {
  id: string
  last_message_at: string | null
  created_at: string | null
}

/** Conversations of this account that the options select, minus any with a live flow. */
async function selectCandidates(
  db: SupabaseClient,
  opts: PurgeOptions,
): Promise<{ ids: string[]; skippedActive: number }> {
  let rows: ConversationRow[] = []
  if (opts.conversationIds) {
    const wanted = [...new Set(opts.conversationIds)]
    for (const chunk of chunks(wanted)) {
      const { data, error } = await db
        .from('conversations')
        .select('id, last_message_at, created_at')
        .eq('account_id', opts.accountId)
        .in('id', chunk)
      if (error) throw error
      rows.push(...((data ?? []) as ConversationRow[]))
    }
  } else {
    const { data, error } = await db
      .from('conversations')
      .select('id, last_message_at, created_at')
      .eq('account_id', opts.accountId)
    if (error) throw error
    rows = (data ?? []) as ConversationRow[]
  }

  if (opts.idleBefore) {
    const cutoff = Date.parse(opts.idleBefore)
    rows = rows.filter((r) => {
      const last = Date.parse(r.last_message_at ?? r.created_at ?? '')
      return Number.isFinite(last) && last < cutoff
    })
  }

  const candidateIds = rows.map((r) => r.id)
  const active = new Set<string>()
  for (const chunk of chunks(candidateIds)) {
    const { data, error } = await db
      .from('flow_runs')
      .select('conversation_id')
      .eq('account_id', opts.accountId)
      .eq('status', 'active')
      .in('conversation_id', chunk)
    if (error) throw error
    for (const r of (data ?? []) as { conversation_id: string | null }[]) {
      if (r.conversation_id) active.add(r.conversation_id)
    }
  }

  const ids = candidateIds.filter((id) => !active.has(id))
  return { ids, skippedActive: candidateIds.length - ids.length }
}

interface MessageRow {
  id: string
  conversation_id: string
  media_url: string | null
}

/**
 * Every chat-media URL that a message of this account still holds, with
 * the conversation it belongs to. Used both to find the purge's own files
 * and to check whether a file is referenced by a message that stays.
 */
async function accountChatMediaMessages(
  db: SupabaseClient,
  accountId: string,
  conversationIds: string[],
): Promise<MessageRow[]> {
  const rows: MessageRow[] = []
  for (const chunk of chunks(conversationIds)) {
    const { data, error } = await db
      .from('messages')
      .select('id, conversation_id, media_url')
      .in('conversation_id', chunk)
      .like('media_url', `%${CHAT_BUCKET}/account-${accountId}/%`)
    if (error) throw error
    rows.push(...((data ?? []) as MessageRow[]))
  }
  return rows
}

/**
 * Text from non-message sources that can point at a chat photo: template
 * headers, flow node configs, automation steps and quick replies. A file is
 * kept when any of these mentions its object path.
 */
async function otherReferenceTexts(db: SupabaseClient, accountId: string): Promise<string[]> {
  const texts: string[] = []

  const templates = await db
    .from('message_templates')
    .select('header_media_url')
    .eq('account_id', accountId)
  if (templates.error) throw templates.error
  for (const r of (templates.data ?? []) as { header_media_url: string | null }[]) {
    if (r.header_media_url) texts.push(r.header_media_url)
  }

  const quick = await db
    .from('quick_replies')
    .select('content_text, interactive_payload')
    .eq('account_id', accountId)
  if (quick.error) throw quick.error
  for (const r of (quick.data ?? []) as {
    content_text: string | null
    interactive_payload: unknown
  }[]) {
    if (r.content_text) texts.push(r.content_text)
    if (r.interactive_payload) texts.push(JSON.stringify(r.interactive_payload))
  }

  const flows = await db.from('flows').select('id').eq('account_id', accountId)
  if (flows.error) throw flows.error
  const flowIds = ((flows.data ?? []) as { id: string }[]).map((f) => f.id)
  for (const chunk of chunks(flowIds)) {
    const { data, error } = await db.from('flow_nodes').select('config').in('flow_id', chunk)
    if (error) throw error
    for (const r of (data ?? []) as { config: unknown }[]) {
      if (r.config) texts.push(JSON.stringify(r.config))
    }
  }

  const automations = await db.from('automations').select('id').eq('account_id', accountId)
  if (automations.error) throw automations.error
  const automationIds = ((automations.data ?? []) as { id: string }[]).map((a) => a.id)
  for (const chunk of chunks(automationIds)) {
    const { data, error } = await db
      .from('automation_steps')
      .select('step_config')
      .in('automation_id', chunk)
    if (error) throw error
    for (const r of (data ?? []) as { step_config: unknown }[]) {
      if (r.step_config) texts.push(JSON.stringify(r.step_config))
    }
  }

  return texts
}

/** Remove a file under the chat bucket, ignoring one that is already gone. */
async function unlinkChatFile(objectPath: string): Promise<void> {
  const root = path.resolve(mediaRoot(), CHAT_BUCKET)
  const target = path.resolve(root, ...objectPath.split('/'))
  if (!target.startsWith(root + path.sep)) return
  try {
    await fs.unlink(target)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

/**
 * Clear chats for one account. Scoped by `account_id` at every step, so an
 * id from another account is never selected or deleted.
 */
export async function purgeConversations(
  db: SupabaseClient,
  opts: PurgeOptions,
): Promise<PurgeResult> {
  const dryRun = opts.dryRun === true
  const { ids, skippedActive } = await selectCandidates(db, opts)

  const empty: PurgeResult = {
    dryRun,
    conversations: 0,
    messages: 0,
    files: 0,
    keptFiles: 0,
    skippedActive,
  }
  if (ids.length === 0) return empty

  const purgeSet = new Set(ids)
  const purgedMessages = await accountChatMediaMessages(db, opts.accountId, ids)
  const messageCount = await countMessages(db, ids)

  // Every chat-media object this purge would remove.
  const candidates = new Set<string>()
  for (const m of purgedMessages) {
    const object = chatMediaObjectPath(m.media_url, opts.accountId)
    if (object) candidates.add(object)
  }

  // References that survive the purge: chat-media messages of this
  // account that are not being purged, plus the non-message sources.
  const allIds = await allConversationIds(db, opts.accountId)
  const survivingTexts: string[] = []
  for (const m of await accountChatMediaMessages(db, opts.accountId, allIds)) {
    if (!purgeSet.has(m.conversation_id) && m.media_url) survivingTexts.push(m.media_url)
  }
  survivingTexts.push(...(await otherReferenceTexts(db, opts.accountId)))
  const haystack = survivingTexts.join('\n')

  const toDelete: string[] = []
  let kept = 0
  for (const object of candidates) {
    if (haystack.includes(object)) kept += 1
    else toDelete.push(object)
  }

  const result: PurgeResult = {
    dryRun,
    conversations: ids.length,
    messages: messageCount,
    files: toDelete.length,
    keptFiles: kept,
    skippedActive,
  }
  if (dryRun) return result

  // Rows first, so a failure here leaves the chat intact.
  for (const chunk of chunks(ids)) {
    const { error } = await db
      .from('conversations')
      .delete()
      .eq('account_id', opts.accountId)
      .in('id', chunk)
    if (error) throw error
  }

  for (const object of toDelete) {
    await unlinkChatFile(object)
  }

  return result
}

async function allConversationIds(db: SupabaseClient, accountId: string): Promise<string[]> {
  const { data, error } = await db.from('conversations').select('id').eq('account_id', accountId)
  if (error) throw error
  return ((data ?? []) as { id: string }[]).map((r) => r.id)
}

async function countMessages(db: SupabaseClient, conversationIds: string[]): Promise<number> {
  let total = 0
  for (const chunk of chunks(conversationIds)) {
    const { data, error } = await db.from('messages').select('id').in('conversation_id', chunk)
    if (error) throw error
    total += (data ?? []).length
  }
  return total
}

export interface RetentionAccountResult extends PurgeCounts {
  accountId: string
  retentionDays: number
  error?: string
}

/**
 * Retention pass for every account: purge chats idle for longer than the
 * account's `chat_retention_days`. An account that fails is recorded and the
 * others still run.
 */
export async function purgeIdleChatsForAllAccounts(
  db: SupabaseClient,
  opts: { now?: Date; dryRun?: boolean } = {},
): Promise<RetentionAccountResult[]> {
  const now = opts.now ?? new Date()
  const { data, error } = await db.from('accounts').select('id, chat_retention_days')
  if (error) throw error

  const results: RetentionAccountResult[] = []
  for (const account of (data ?? []) as { id: string; chat_retention_days: number | null }[]) {
    const retentionDays = account.chat_retention_days ?? 90
    const cutoff = new Date(now.getTime() - retentionDays * DAY_MS).toISOString()
    try {
      const r = await purgeConversations(db, {
        accountId: account.id,
        idleBefore: cutoff,
        dryRun: opts.dryRun,
      })
      results.push({
        accountId: account.id,
        retentionDays,
        conversations: r.conversations,
        messages: r.messages,
        files: r.files,
        keptFiles: r.keptFiles,
        skippedActive: r.skippedActive,
      })
    } catch (err) {
      results.push({
        accountId: account.id,
        retentionDays,
        conversations: 0,
        messages: 0,
        files: 0,
        keptFiles: 0,
        skippedActive: 0,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return results
}
