import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ compose: vi.fn() }))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({ accountId: 'acc-1', userId: 'user-1', supabase: {} }),
  toErrorResponse: (err: unknown) => {
    throw err
  },
}))
vi.mock('@/lib/ai/config', () => ({ loadAiConfig: async () => ({}) }))
vi.mock('@/lib/ai/compose-reply', () => ({ composeGroundedReply: h.compose }))

import { POST } from './route'
import { buyButtonReply, buyNowTargetFor } from '@/lib/woocommerce/buy-button'
import { fixtureSnapshot } from '@/lib/woocommerce/catalogue-fixtures'
import { planConversation } from '@/lib/woocommerce/query-planner'

const post = async () =>
  (
    await POST(
      new Request('http://localhost/api/ai/playground', {
        method: 'POST',
        body: JSON.stringify({ messages: [{ role: 'user', content: 'I want to buy this' }] }),
      }),
    )
  ).json()

const retrieval = { items: [], plan: planConversation([]), headline: '' }

describe('POST /api/ai/playground', () => {
  it('returns the Buy now button and remembers its link', async () => {
    const target = buyNowTargetFor(fixtureSnapshot().items[0])!
    const buyButton = buyButtonReply(target, '')
    h.compose.mockResolvedValue({ text: buyButton.fallbackText, handoff: false, retrieval, buyButton })
    const data = await post()
    expect(data.reply).toBe(buyButton.body)
    expect(data.button).toEqual({ label: 'Buy now', url: target.checkoutUrl })
    expect(data.context).toContain(target.checkoutUrl)
  })

  it('returns ordinary replies without a button', async () => {
    h.compose.mockResolvedValue({ text: 'Hello there!', handoff: false, retrieval })
    const data = await post()
    expect(data.reply).toBe('Hello there!')
    expect(data.button).toBeUndefined()
  })
})
