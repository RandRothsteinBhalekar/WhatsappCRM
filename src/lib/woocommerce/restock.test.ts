import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  listWaitingByAccount: vi.fn(),
  markWaitlistNotified: vi.fn(),
  tagRestockPending: vi.fn(),
  fetchRestProductById: vi.fn(),
  fetchStoreProductById: vi.fn(),
  engineSendText: vi.fn(),
  engineSendTemplate: vi.fn(),
  decrypt: vi.fn((s: string) => s),
}))

vi.mock('./waitlist', () => ({
  listWaitingByAccount: h.listWaitingByAccount,
  markWaitlistNotified: h.markWaitlistNotified,
  tagRestockPending: h.tagRestockPending,
}))
vi.mock('./rest-api', () => ({
  fetchRestProductById: h.fetchRestProductById,
}))
vi.mock('./store-api', () => ({
  fetchStoreProductById: h.fetchStoreProductById,
}))
vi.mock('@/lib/automations/meta-send', () => ({
  engineSendText: h.engineSendText,
  engineSendTemplate: h.engineSendTemplate,
}))
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: h.decrypt,
}))

import { processAccountRestock } from './restock'

function dbStub(lastCustomerAt: string | null) {
  const maybeSingle = vi.fn().mockResolvedValue({
    data: lastCustomerAt ? { created_at: lastCustomerAt } : null,
  })
  return {
    from: vi.fn((table: string) => {
      if (table === 'messages') {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: () => ({
                  limit: () => ({ maybeSingle }),
                }),
              }),
            }),
          }),
        }
      }
      if (table === 'conversations') {
        return {
          update: () => ({ eq: vi.fn().mockResolvedValue({ error: null }) }),
        }
      }
      return {}
    }),
  }
}

const config = {
  account_id: 'acct-1',
  store_url: 'https://shop.example',
  is_active: true,
  consumer_key: null,
  consumer_secret: null,
  restock_template_name: null as string | null,
  restock_template_language: 'en_US',
  created_by: 'user-1',
}

describe('processAccountRestock', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.listWaitingByAccount.mockResolvedValue([
      {
        id: 'w1',
        account_id: 'acct-1',
        contact_id: 'c1',
        conversation_id: 'conv1',
        woo_product_id: 10,
        product_name: 'Herbarium Bloom',
        permalink: 'https://shop.example/p/10',
        status: 'waiting',
      },
    ])
    h.fetchStoreProductById.mockResolvedValue({
      id: 10,
      name: 'Herbarium Bloom',
      permalink: 'https://shop.example/p/10',
      inStock: true,
      priceLabel: '$89',
      priceAmount: 89,
      size: 'Queen',
      sizeSlug: 'queen',
      threadCount: null,
    })
    h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'wamid.1' })
    h.engineSendTemplate.mockResolvedValue({ whatsapp_message_id: 'wamid.2' })
    h.markWaitlistNotified.mockResolvedValue(undefined)
    h.tagRestockPending.mockResolvedValue(undefined)
  })

  it('sends free-form text when inside the 24h window', async () => {
    const db = dbStub(new Date().toISOString())
    const result = await processAccountRestock(db as never, config)
    expect(h.engineSendText).toHaveBeenCalled()
    expect(h.engineSendTemplate).not.toHaveBeenCalled()
    expect(h.markWaitlistNotified).toHaveBeenCalledWith(db, 'w1')
    expect(result.notified).toBe(1)
  })

  it('uses the restock template when configured', async () => {
    const db = dbStub(new Date(0).toISOString())
    const result = await processAccountRestock(db as never, {
      ...config,
      restock_template_name: 'restock_alert',
    })
    expect(h.engineSendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ templateName: 'restock_alert' }),
    )
    expect(result.notified).toBe(1)
  })

  it('falls back to staff tagging outside the window without a template', async () => {
    const db = dbStub(new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString())
    const result = await processAccountRestock(db as never, config)
    expect(h.engineSendText).not.toHaveBeenCalled()
    expect(h.tagRestockPending).toHaveBeenCalled()
    expect(result.staffFallback).toBe(1)
    expect(h.markWaitlistNotified).not.toHaveBeenCalled()
  })

  it('skips when still out of stock', async () => {
    h.fetchStoreProductById.mockResolvedValue({
      id: 10,
      name: 'Herbarium Bloom',
      permalink: 'https://shop.example/p/10',
      inStock: false,
      priceLabel: '$89',
      priceAmount: 89,
      size: 'Queen',
      sizeSlug: 'queen',
      threadCount: null,
    })
    const db = dbStub(new Date().toISOString())
    const result = await processAccountRestock(db as never, config)
    expect(result.notified).toBe(0)
    expect(h.engineSendText).not.toHaveBeenCalled()
  })
})
