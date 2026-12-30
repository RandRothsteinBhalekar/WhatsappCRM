import { describe, expect, it } from 'vitest'
import { fixtureSnapshot } from './catalogue-fixtures'
import { planConversation } from './query-planner'
import { selectFromCatalogue, type ProductRetrieval } from './retrieve-products'
import {
  buyNowPayload,
  orderBuyTarget,
  shownFollowupTarget,
} from './buy-button'

const snap = fixtureSnapshot()

function retrieval(turns: string[], cited?: string[]): ProductRetrieval {
  const plan = planConversation(turns, { designs: snap.designs })
  const sel = selectFromCatalogue(snap.items, plan, { citedPermalinks: cited })
  return {
    configured: true,
    plan,
    ...sel,
    excerpts: [],
    isKnownPermalink: snap.isKnownPermalink,
  }
}

describe('buy button helpers', () => {
  it('builds a Buy now CTA to checkout with the item added', () => {
    const comforter = snap.items.find((item) => item.type === 'comforter')!
    const target = orderBuyTarget({
      ...retrieval(['I want to place an order']),
      plan: { ...retrieval(['I want to place an order']).plan, intent: 'order' },
      items: [comforter],
    })
    expect(target?.checkoutUrl).toBe(
      `https://shop.example/checkout/?add-to-cart=${comforter.id}`,
    )
    expect(buyNowPayload(target!).url).toBe(target!.checkoutUrl)
    expect(buyNowPayload(target!).display_text).toBe('Buy now')
  })

  it('does not build a Buy button when several order items remain', () => {
    const cat = retrieval(['I want to place an order'])
    expect(cat.items.length).toBeGreaterThan(1)
    expect(orderBuyTarget({ ...cat, plan: { ...cat.plan, intent: 'order' } })).toBeNull()
  })

  it('builds a Buy button when the order reply names exactly one checkout URL', () => {
    const cat = retrieval(['I want to place an order'])
    const items = snap.items.filter((item) => item.inStock).slice(0, 3)
    const chosen = items[0]
    const target = orderBuyTarget(
      { ...cat, plan: { ...cat.plan, intent: 'order' }, items },
      `Checkout here: https://shop.example/checkout/?add-to-cart=${chosen.id}`,
    )
    expect(target?.item.id).toBe(chosen.id)
  })

  it('picks the in-stock product whose link was shown', () => {
    const item = snap.items.find((row) => row.inStock)!
    const cat = retrieval(['hello'])
    const target = shownFollowupTarget(
      { ...cat, items: [item] },
      `${item.name} ${item.permalink}`,
    )
    expect(target?.item.id).toBe(item.id)
  })

  it('follows up on the product the reply led with', () => {
    const [a, b] = snap.items.filter((item) => item.inStock)
    const cat = retrieval(['hello'])
    const target = shownFollowupTarget(
      { ...cat, items: [a, b] },
      `${b.permalink}\n${a.permalink}`,
    )
    expect(target?.item.id).toBe(b.id)
  })

  it('skips sold-out products', () => {
    const soldOut = snap.items.find((row) => !row.inStock)!
    const cat = retrieval(['hello'])
    expect(
      shownFollowupTarget({ ...cat, items: [soldOut] }, soldOut.permalink),
    ).toBeNull()
  })
})
