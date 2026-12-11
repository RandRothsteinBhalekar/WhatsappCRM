import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  chatMediaObjectPath,
  purgeConversations,
  purgeIdleChatsForAllAccounts,
} from './purge-chats'

type Row = Record<string, unknown>
type Tables = Record<string, Row[]>

/**
 * Minimal in-memory stand-in for the compat client. Supports the chain the
 * purge code uses: select / delete, eq, in, like, and awaiting the builder.
 */
function fakeDb(tables: Tables) {
  function builder(table: string) {
    const filters: Array<(r: Row) => boolean> = []
    let mode: 'select' | 'delete' = 'select'
    const run = () => {
      const rows = tables[table] ?? []
      const matched = rows.filter((r) => filters.every((f) => f(r)))
      if (mode === 'delete') {
        tables[table] = rows.filter((r) => !matched.includes(r))
        return { data: matched, error: null }
      }
      return { data: matched.map((r) => ({ ...r })), error: null }
    }
    const b = {
      select() {
        return b
      },
      delete() {
        mode = 'delete'
        return b
      },
      eq(col: string, val: unknown) {
        filters.push((r) => r[col] === val)
        return b
      },
      in(col: string, vals: unknown[]) {
        filters.push((r) => vals.includes(r[col]))
        return b
      },
      like(col: string, pattern: string) {
        const re = new RegExp(
          '^' + pattern.split('%').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$',
        )
        filters.push((r) => typeof r[col] === 'string' && re.test(r[col] as string))
        return b
      },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        return Promise.resolve(run()).then(resolve, reject)
      },
    }
    return b
  }
  return { from: (table: string) => builder(table) } as unknown as Parameters<typeof purgeConversations>[0]
}

const A = 'acct-a'
const B = 'acct-b'
const OLD = '2025-01-01T00:00:00.000Z'
const RECENT = '2026-11-30T00:00:00.000Z'

function baseTables(): Tables {
  return {
    conversations: [
      { id: 'c1', account_id: A, last_message_at: OLD, created_at: OLD },
      { id: 'c2', account_id: A, last_message_at: RECENT, created_at: OLD },
      { id: 'cB', account_id: B, last_message_at: OLD, created_at: OLD },
    ],
    messages: [
      { id: 'm1', conversation_id: 'c1', media_url: `/api/media/chat-media/account-${A}/inbound/1-image.jpg` },
      { id: 'm2', conversation_id: 'c1', media_url: null },
      { id: 'm3', conversation_id: 'c1', media_url: `/api/media/chat-media/account-${A}/inbound/shared.jpg` },
      { id: 'm4', conversation_id: 'c2', media_url: `/api/media/chat-media/account-${A}/inbound/shared.jpg` },
      { id: 'm5', conversation_id: 'c1', media_url: `/api/media/chat-media/account-${A}/outbound/tpl.png` },
      { id: 'm6', conversation_id: 'c1', media_url: `/api/media/chat-media/account-${A}/outbound/flow.jpg` },
      { id: 'mB', conversation_id: 'cB', media_url: `/api/media/chat-media/account-${B}/inbound/b.jpg` },
    ],
    flow_runs: [],
    message_templates: [
      { account_id: A, header_media_url: `/api/media/chat-media/account-${A}/outbound/tpl.png` },
    ],
    quick_replies: [],
    flows: [{ id: 'f1', account_id: A }],
    flow_nodes: [
      { flow_id: 'f1', config: { mediaUrl: `/api/media/chat-media/account-${A}/outbound/flow.jpg` } },
    ],
    automations: [],
    automation_steps: [],
    accounts: [
      { id: A, chat_retention_days: 90 },
      { id: B, chat_retention_days: 30 },
    ],
  }
}

let root: string

async function writeChatFile(accountId: string, object: string) {
  const file = path.join(root, 'chat-media', `account-${accountId}`, object)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, 'x')
  return file
}

async function exists(p: string) {
  return fs.access(p).then(() => true, () => false)
}

describe('chatMediaObjectPath', () => {
  it('returns the object path for a local chat photo of the account', () => {
    expect(chatMediaObjectPath(`/api/media/chat-media/account-${A}/inbound/x.jpg`, A)).toBe(
      `account-${A}/inbound/x.jpg`,
    )
  })

  it('accepts an absolute site URL to the same photo', () => {
    expect(
      chatMediaObjectPath(`https://example.ngrok-free.dev/api/media/chat-media/account-${A}/inbound/x.jpg`, A),
    ).toBe(`account-${A}/inbound/x.jpg`)
  })

  it('rejects other accounts, other buckets, Meta proxy URLs and traversal', () => {
    expect(chatMediaObjectPath(`/api/media/chat-media/account-${B}/inbound/x.jpg`, A)).toBeNull()
    expect(chatMediaObjectPath('/api/media/flow-media/x.jpg', A)).toBeNull()
    expect(chatMediaObjectPath('/api/whatsapp/media/123', A)).toBeNull()
    expect(chatMediaObjectPath(`/api/media/chat-media/account-${A}/../../x.jpg`, A)).toBeNull()
    expect(chatMediaObjectPath(null, A)).toBeNull()
  })
})

describe('purgeConversations', () => {
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-chats-'))
    process.env.MEDIA_ROOT = root
  })

  afterEach(async () => {
    delete process.env.MEDIA_ROOT
    await fs.rm(root, { recursive: true, force: true })
  })

  it('deletes the conversation and its own chat photo, keeps the other chat', async () => {
    const tables = baseTables()
    const own = await writeChatFile(A, 'inbound/1-image.jpg')
    const kept = await writeChatFile(A, 'inbound/shared.jpg')
    const db = fakeDb(tables)

    const result = await purgeConversations(db, { accountId: A, conversationIds: ['c1'] })

    expect(result.conversations).toBe(1)
    expect(tables.conversations.map((c) => c.id)).toEqual(['c2', 'cB'])
    expect(await exists(own)).toBe(false)
    expect(await exists(kept)).toBe(true)
  })

  it('keeps a file that a surviving message still points at', async () => {
    const tables = baseTables()
    const shared = await writeChatFile(A, 'inbound/shared.jpg')
    const result = await purgeConversations(fakeDb(tables), {
      accountId: A,
      conversationIds: ['c1'],
    })
    // shared.jpg (c2 still uses it), tpl.png (template) and flow.jpg (flow node) stay.
    expect(result.keptFiles).toBe(3)
    expect(result.files).toBe(1)
    expect(await exists(shared)).toBe(true)
  })

  it('keeps files still used by a template header or a flow node', async () => {
    const tables = baseTables()
    const tpl = await writeChatFile(A, 'outbound/tpl.png')
    const flow = await writeChatFile(A, 'outbound/flow.jpg')
    await purgeConversations(fakeDb(tables), { accountId: A, conversationIds: ['c1'] })
    expect(await exists(tpl)).toBe(true)
    expect(await exists(flow)).toBe(true)
  })

  it('dry run reports counts and deletes nothing', async () => {
    const tables = baseTables()
    const own = await writeChatFile(A, 'inbound/1-image.jpg')
    const before = JSON.stringify(tables)

    const result = await purgeConversations(fakeDb(tables), {
      accountId: A,
      conversationIds: ['c1'],
      dryRun: true,
    })

    expect(result.dryRun).toBe(true)
    expect(result.conversations).toBe(1)
    expect(result.messages).toBe(5)
    expect(result.files).toBe(1)
    expect(JSON.stringify(tables)).toBe(before)
    expect(await exists(own)).toBe(true)
  })

  it('never touches another account, even when its id is passed in', async () => {
    const tables = baseTables()
    const bFile = await writeChatFile(B, 'inbound/b.jpg')
    await purgeConversations(fakeDb(tables), { accountId: A, conversationIds: ['cB'] })
    expect(tables.conversations.map((c) => c.id)).toContain('cB')
    expect(await exists(bFile)).toBe(true)
  })

  it('idle cutoff skips a chat with recent activity', async () => {
    const tables = baseTables()
    const result = await purgeConversations(fakeDb(tables), {
      accountId: A,
      idleBefore: '2026-01-01T00:00:00.000Z',
    })
    expect(result.conversations).toBe(1)
    expect(tables.conversations.map((c) => c.id)).toContain('c2')
  })

  it('leaves a conversation alone while a flow is waiting on the customer', async () => {
    const tables = baseTables()
    tables.flow_runs = [{ account_id: A, conversation_id: 'c1', status: 'active' }]
    const result = await purgeConversations(fakeDb(tables), {
      accountId: A,
      conversationIds: ['c1'],
    })
    expect(result.conversations).toBe(0)
    expect(result.skippedActive).toBe(1)
    expect(tables.conversations.map((c) => c.id)).toContain('c1')
  })
})

describe('purgeIdleChatsForAllAccounts', () => {
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'purge-chats-'))
    process.env.MEDIA_ROOT = root
  })

  afterEach(async () => {
    delete process.env.MEDIA_ROOT
    await fs.rm(root, { recursive: true, force: true })
  })

  it('applies each account its own retention window', async () => {
    const tables = baseTables()
    // B has 30 days retention; its chat is from 2025, so it is purged.
    // A has 90 days; its c1 is also from 2025 and is purged. c2 is recent.
    const results = await purgeIdleChatsForAllAccounts(fakeDb(tables), { now: new Date('2026-12-02T00:00:00.000Z') })
    const byAccount = Object.fromEntries(results.map((r) => [r.accountId, r]))
    expect(byAccount[A].retentionDays).toBe(90)
    expect(byAccount[B].retentionDays).toBe(30)
    expect(byAccount[A].conversations).toBe(1)
    expect(byAccount[B].conversations).toBe(1)
    expect(tables.conversations.map((c) => c.id)).toEqual(['c2'])
  })

  it('records a failing account and still runs the rest', async () => {
    const tables = baseTables()
    const db = fakeDb(tables)
    const realFrom = db.from.bind(db)
    let calls = 0
    ;(db as unknown as { from: (t: string) => unknown }).from = (t: string) => {
      if (t === 'conversations' && ++calls === 2) throw new Error('boom')
      return realFrom(t)
    }
    const results = await purgeIdleChatsForAllAccounts(db, { now: new Date('2026-12-02T00:00:00.000Z') })
    expect(results.some((r) => r.error === 'boom')).toBe(true)
    expect(results.length).toBe(2)
  })
})
