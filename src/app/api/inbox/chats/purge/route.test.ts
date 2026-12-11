import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  role: 'agent' as 'agent' | 'admin' | null,
  conversation: null as { id: string } | null,
  purgeCalls: [] as Array<Record<string, unknown>>,
}))

class FakeAuthError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

vi.mock('@/lib/auth/account', () => ({
  requireRole: vi.fn(async (min: 'agent' | 'admin') => {
    if (h.role === null) throw new FakeAuthError(401, 'Unauthorized')
    if (min === 'admin' && h.role !== 'admin') throw new FakeAuthError(403, 'Forbidden')
    return { accountId: 'acc-1', userId: 'user-1', role: h.role }
  }),
  toErrorResponse: (err: FakeAuthError) =>
    Response.json({ error: err.message }, { status: err.status }),
}))

vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        maybeSingle: () => Promise.resolve({ data: h.conversation, error: null }),
      }
      return builder
    },
  }),
}))

vi.mock('@/lib/inbox/purge-chats', () => ({
  purgeConversations: vi.fn(async (_db: unknown, opts: Record<string, unknown>) => {
    h.purgeCalls.push(opts)
    return {
      dryRun: opts.dryRun === true,
      conversations: 1,
      messages: 4,
      files: 1,
      keptFiles: 0,
      skippedActive: 0,
    }
  }),
}))

import { GET, POST } from './route'

const ID = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b'

function post(body: unknown) {
  return new Request('http://localhost/api/inbox/chats/purge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function get(query: string) {
  return new Request(`http://localhost/api/inbox/chats/purge?${query}`)
}

beforeEach(() => {
  h.role = 'agent'
  h.conversation = { id: ID }
  h.purgeCalls = []
})

describe('/api/inbox/chats/purge', () => {
  it('returns 401 without a session', async () => {
    h.role = null
    const res = await POST(post({ conversationId: ID }))
    expect(res.status).toBe(401)
    expect(h.purgeCalls).toHaveLength(0)
  })

  it('agent clears one chat in their own account', async () => {
    const res = await POST(post({ conversationId: ID }))
    expect(res.status).toBe(200)
    expect(h.purgeCalls).toEqual([
      { accountId: 'acc-1', conversationIds: [ID], dryRun: false },
    ])
  })

  it('returns 404 for a conversation outside the account, without purging', async () => {
    h.conversation = null
    const res = await POST(post({ conversationId: ID }))
    expect(res.status).toBe(404)
    expect(h.purgeCalls).toHaveLength(0)
  })

  it('returns 400 for a non-UUID conversation id', async () => {
    const res = await POST(post({ conversationId: 'nope' }))
    expect(res.status).toBe(400)
    expect(h.purgeCalls).toHaveLength(0)
  })

  it('agent cannot clear every chat (403)', async () => {
    h.role = 'agent'
    const res = await POST(post({ scope: 'account' }))
    expect(res.status).toBe(403)
    expect(h.purgeCalls).toHaveLength(0)
  })

  it('admin clears every chat in their account', async () => {
    h.role = 'admin'
    const res = await POST(post({ scope: 'account' }))
    expect(res.status).toBe(200)
    expect(h.purgeCalls).toEqual([
      { accountId: 'acc-1', conversationIds: undefined, dryRun: false },
    ])
  })

  it('GET is a dry run: it reports and never deletes', async () => {
    h.role = 'admin'
    const res = await GET(get('scope=account'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.dryRun).toBe(true)
    expect(h.purgeCalls[0]).toMatchObject({ dryRun: true, accountId: 'acc-1' })
  })
})
