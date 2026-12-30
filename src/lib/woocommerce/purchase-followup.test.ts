import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  customerHasOrderSince: vi.fn(),
  engineSendText: vi.fn(),
  engineSendCtaUrl: vi.fn(),
  engineSendTemplate: vi.fn(),
  decrypt: vi.fn((s: string) => s),
  inStock: true,
}))

vi.mock('./catalogue', () => ({
  loadCatalogue: async () => ({ items: [{ id: 10, inStock: h.inStock }] }),
}))
vi.mock('./orders', () => ({
  customerHasOrderSince: h.customerHasOrderSince,
}))
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  engineSendCtaUrl: h.engineSendCtaUrl,
}))
vi.mock('@/lib/automations/meta-send', () => ({
  engineSendTemplate: h.engineSendTemplate,
}))
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: h.decrypt,
}))

import { processAccountFollowups } from './purchase-followup'

const NOW = new Date('2026-12-23T10:00:00.000Z')
const QUIET = '2026-12-22T12:00:00.000Z'

function dbStub(opts: {
  rows?: Record<string, unknown>[]
  contact?: Record<string, unknown> | null
  assigned?: string | null
  lastCustomerAt?: string | null
}) {
  const updates: Record<string, unknown>[] = []
  const chain = (result: unknown) => {
    const api: Record<string, unknown> = {}
    const self = () => api
    api.select = self
    api.eq = self
    api.lte = self
    api.order = self
    api.limit = self
    api.maybeSingle = async () => result
    api.then = (
      resolve: (value: unknown) => unknown,
      reject?: (reason: unknown) => unknown,
    ) => Promise.resolve(result).then(resolve, reject)
    api.update = (patch: Record<string, unknown>) => {
      updates.push(patch)
      return api
    }
    return api
  }

  return {
    updates,
    from: vi.fn((table: string) => {
      if (table === 'purchase_followups') {
        return chain({ data: opts.rows ?? [], error: null })
      }
      if (table === 'contacts') {
        return chain({ data: opts.contact ?? null, error: null })
      }
      if (table === 'conversations') {
        return chain({
          data: { assigned_agent_id: opts.assigned ?? null },
          error: null,
        })
      }
      if (table === 'messages') {
        return chain({
          data: opts.lastCustomerAt ? { created_at: opts.lastCustomerAt } : null,
          error: null,
        })
      }
      if (table === 'profiles') {
        return chain({ data: { user_id: 'user-1' }, error: null })
      }
      return chain({ data: null, error: null })
    }),
  }
}

const config = {
  account_id: 'acct-1',
  store_url: 'https://shop.example',
  is_active: true,
  consumer_key: 'ck',
  consumer_secret: 'cs',
  followup_enabled: true,
  followup_template_name: null as string | null,
  followup_template_language: 'en_US',
  created_by: 'user-1',
}

const dueRow = {
  id: 'f1',
  account_id: 'acct-1',
  contact_id: 'c1',
  conversation_id: 'conv1',
  woo_product_id: 10,
  product_name: 'Olive Grove',
  checkout_url: 'https://shop.example/checkout/?add-to-cart=10',
  due_at: '2026-12-22T10:00:00.000Z',
  created_at: '2026-12-22T09:00:00.000Z',
  status: 'pending',
}

describe('processAccountFollowups', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.inStock = true
    h.customerHasOrderSince.mockResolvedValue(false)
    h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'wamid.1' })
    h.engineSendCtaUrl.mockResolvedValue({ whatsapp_message_id: 'wamid.2' })
    h.engineSendTemplate.mockResolvedValue({ whatsapp_message_id: 'wamid.3' })
  })

  it('sends the link as text when the Buy now button fails', async () => {
    h.engineSendCtaUrl.mockRejectedValue(new Error('nope'))
    const db = dbStub({
      rows: [dueRow],
      contact: { id: 'c1', phone: '61400000000', marketing_opt_out_at: null },
      lastCustomerAt: QUIET,
    })
    const result = await processAccountFollowups(db as never, config, { now: NOW })
    expect(h.engineSendText.mock.calls[0][0].text).toContain(dueRow.checkout_url)
    expect(result.sent).toBe(1)
  })

  it('sends one Buy now message when inside the 24h window', async () => {
    const db = dbStub({
      rows: [dueRow],
      contact: { id: 'c1', phone: '61400000000', marketing_opt_out_at: null },
      lastCustomerAt: QUIET,
    })
    const result = await processAccountFollowups(db as never, config, { now: NOW })
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.engineSendCtaUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        displayText: 'Buy now',
        url: dueRow.checkout_url,
      }),
    )
    expect(result.sent).toBe(1)
  })

  it('marks purchased and does not send when a matching order exists', async () => {
    h.customerHasOrderSince.mockResolvedValue(true)
    const db = dbStub({
      rows: [dueRow],
      contact: { id: 'c1', phone: '61400000000', marketing_opt_out_at: null },
      lastCustomerAt: QUIET,
    })
    const result = await processAccountFollowups(db as never, config, { now: NOW })
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(result.purchased).toBe(1)
    expect(db.updates.some((row) => row.status === 'purchased')).toBe(true)
  })

  it('skips opted-out contacts', async () => {
    const db = dbStub({
      rows: [dueRow],
      contact: {
        id: 'c1',
        phone: '61400000000',
        marketing_opt_out_at: '2026-12-22T00:00:00.000Z',
      },
    })
    const result = await processAccountFollowups(db as never, config, { now: NOW })
    expect(result.skipped).toBe(1)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('uses the follow-up template outside the 24h window', async () => {
    const db = dbStub({
      rows: [dueRow],
      contact: { id: 'c1', phone: '61400000000', marketing_opt_out_at: null },
      lastCustomerAt: '2026-12-21T10:00:00.000Z',
    })
    const result = await processAccountFollowups(
      db as never,
      { ...config, followup_template_name: 'purchase_followup' },
      { now: NOW },
    )
    expect(h.engineSendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        templateName: 'purchase_followup',
        params: ['Olive Grove'],
        buttonParams: { 0: '10' },
      }),
    )
    expect(result.sent).toBe(1)
  })

  it('falls back to staff outside the window without a template', async () => {
    const db = dbStub({
      rows: [dueRow],
      contact: { id: 'c1', phone: '61400000000', marketing_opt_out_at: null },
      lastCustomerAt: '2026-12-21T10:00:00.000Z',
    })
    const result = await processAccountFollowups(db as never, config, { now: NOW })
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(result.staffFallback).toBe(1)
  })

  it('skips a product that has sold out', async () => {
    h.inStock = false
    const db = dbStub({ rows: [dueRow], contact: { id: 'c1', phone: '614' }, lastCustomerAt: QUIET })
    const result = await processAccountFollowups(db as never, config, { now: NOW })
    expect(result.skipped).toBe(1)
    expect(h.engineSendCtaUrl).not.toHaveBeenCalled()
  })

  it('waits while the customer is still chatting', async () => {
    const db = dbStub({ rows: [dueRow], contact: { id: 'c1', phone: '614' }, lastCustomerAt: NOW.toISOString() })
    await processAccountFollowups(db as never, config, { now: NOW })
    expect(h.engineSendCtaUrl).not.toHaveBeenCalled()
    expect(db.updates[0]).toHaveProperty('due_at')
  })

  it('drops follow-ups that are days overdue', async () => {
    const db = dbStub({ rows: [{ ...dueRow, due_at: '2026-12-15T10:00:00.000Z' }], contact: { id: 'c1' } })
    const result = await processAccountFollowups(db as never, config, { now: NOW })
    expect(result.skipped).toBe(1)
  })

  it('does not send on dry run', async () => {
    const db = dbStub({
      rows: [dueRow],
      contact: { id: 'c1', phone: '61400000000', marketing_opt_out_at: null },
      lastCustomerAt: QUIET,
    })
    const result = await processAccountFollowups(db as never, config, {
      now: NOW,
      dryRun: true,
    })
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(result.sent).toBe(1)
  })
})
