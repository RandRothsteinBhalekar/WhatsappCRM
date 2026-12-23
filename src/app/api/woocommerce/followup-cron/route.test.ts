import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  calls: [] as Array<{ dryRun?: boolean }>,
}))

vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => ({}),
}))

vi.mock('@/lib/woocommerce/purchase-followup', () => ({
  processAllFollowups: vi.fn(async (_db: unknown, opts: { dryRun?: boolean } = {}) => {
    h.calls.push(opts)
    return {
      accounts: 1,
      checked: 1,
      sent: 1,
      purchased: 0,
      skipped: 0,
      staffFallback: 0,
      errors: 0,
    }
  }),
}))

import { GET } from './route'

const SECRET = 'cron-secret-value'

function req(headers: Record<string, string> = {}, query = '') {
  return new Request(`http://localhost/api/woocommerce/followup-cron${query}`, { headers })
}

beforeEach(() => {
  h.calls = []
  process.env.AUTOMATION_CRON_SECRET = SECRET
})

afterEach(() => {
  delete process.env.AUTOMATION_CRON_SECRET
})

describe('/api/woocommerce/followup-cron', () => {
  it('returns 503 when the cron secret is not configured', async () => {
    delete process.env.AUTOMATION_CRON_SECRET
    const res = await GET(req({ 'x-cron-secret': SECRET }))
    expect(res.status).toBe(503)
    expect(h.calls).toHaveLength(0)
  })

  it('returns 401 without the shared secret', async () => {
    const res = await GET(req())
    expect(res.status).toBe(401)
    expect(h.calls).toHaveLength(0)
  })

  it('runs due follow-ups when authorized', async () => {
    const res = await GET(req({ 'x-cron-secret': SECRET }))
    expect(res.status).toBe(200)
    expect(h.calls).toEqual([{ dryRun: false }])
  })

  it('passes dryRun through', async () => {
    const res = await GET(req({ 'x-cron-secret': SECRET }, '?dryRun=1'))
    expect(res.status).toBe(200)
    expect(h.calls).toEqual([{ dryRun: true }])
  })
})
