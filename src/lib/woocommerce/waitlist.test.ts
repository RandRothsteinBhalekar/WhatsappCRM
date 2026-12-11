import { describe, it, expect, vi, beforeEach } from 'vitest'
import { enrollStockWaitlist } from './waitlist'

function mockDb(result: {
  data?: { id: string } | null
  error?: { code?: string; message?: string } | null
}) {
  const maybeSingle = vi.fn().mockResolvedValue(result)
  const select = vi.fn(() => ({ maybeSingle }))
  const insert = vi.fn(() => ({ select }))
  return {
    from: vi.fn(() => ({ insert })),
    _insert: insert,
  }
}

describe('enrollStockWaitlist', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('inserts a waiting row', async () => {
    const db = mockDb({ data: { id: 'w1' }, error: null })
    const out = await enrollStockWaitlist({
      db: db as never,
      accountId: 'a1',
      contactId: 'c1',
      conversationId: 'conv1',
      productId: 42,
      productName: 'Heritage Motif',
      permalink: 'https://shop.example/p/42',
    })
    expect(out).toEqual({ enrolled: true, rowId: 'w1' })
    expect(db._insert).toHaveBeenCalledWith(
      expect.objectContaining({
        woo_product_id: 42,
        status: 'waiting',
      }),
    )
  })

  it('treats unique violations as already enrolled', async () => {
    const db = mockDb({ data: null, error: { code: '23505', message: 'dup' } })
    const out = await enrollStockWaitlist({
      db: db as never,
      accountId: 'a1',
      contactId: 'c1',
      conversationId: 'conv1',
      productId: 42,
    })
    expect(out).toEqual({ enrolled: false })
  })
})
