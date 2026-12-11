import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  calls: [] as Array<{ dryRun?: boolean }>,
}))

vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({}),
}))

vi.mock('@/lib/inbox/purge-chats', () => ({
  purgeIdleChatsForAllAccounts: vi.fn(async (_db: unknown, opts: { dryRun?: boolean } = {}) => {
    h.calls.push(opts)
    return [
      {
        accountId: 'acc-1',
        retentionDays: 90,
        conversations: 2,
        messages: 10,
        files: 1,
        keptFiles: 0,
        skippedActive: 0,
      },
    ]
  }),
}))

import { GET } from './route'

const SECRET = 'cron-secret-value'

function req(headers: Record<string, string> = {}, query = '') {
  return new Request(`http://localhost/api/inbox/chats/retention-cron${query}`, { headers })
}

beforeEach(() => {
  h.calls = []
  process.env.AUTOMATION_CRON_SECRET = SECRET
})

afterEach(() => {
  delete process.env.AUTOMATION_CRON_SECRET
})

describe('/api/inbox/chats/retention-cron', () => {
  it('returns 503 when the cron secret is not configured', async () => {
    delete process.env.AUTOMATION_CRON_SECRET
    const res = await GET(req({ 'x-cron-secret': SECRET }))
    expect(res.status).toBe(503)
    expect(h.calls).toHaveLength(0)
  })

  it('returns 401 without the secret', async () => {
    const res = await GET(req())
    expect(res.status).toBe(401)
    expect(h.calls).toHaveLength(0)
  })

  it('returns 401 with a wrong secret of the same length', async () => {
    const res = await GET(req({ 'x-cron-secret': 'x'.repeat(SECRET.length) }))
    expect(res.status).toBe(401)
    expect(h.calls).toHaveLength(0)
  })

  it('runs the retention pass with the right secret', async () => {
    const res = await GET(req({ 'x-cron-secret': SECRET }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.dryRun).toBe(false)
    expect(body.accounts[0].conversations).toBe(2)
    expect(h.calls[0]).toEqual({ dryRun: false })
  })

  it('?dryRun=1 is passed through as a dry run', async () => {
    const res = await GET(req({ 'x-cron-secret': SECRET }, '?dryRun=1'))
    const body = await res.json()
    expect(body.dryRun).toBe(true)
    expect(h.calls[0]).toEqual({ dryRun: true })
  })
})
