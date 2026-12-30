import { describe, expect, it } from 'vitest'
import { fixtureSnapshot } from '@/lib/woocommerce/catalogue-fixtures'
import { productSpecsFrom } from '@/lib/woocommerce/infer-size'
import { planConversation } from '@/lib/woocommerce/query-planner'
import { guardProductReply } from '@/lib/woocommerce/reply-guard'
import { buildOrderReply, selectFromCatalogue } from '@/lib/woocommerce/retrieve-products'
import { extraBudget, mattressSizeOf, ordinalOf, priceOrderOf } from '@/lib/woocommerce/shopper-language'
import { approvedInstructions, unsupportedClaim } from './claim-guard'
import { asksForHuman, endsPurchase, isComplaint, isTracking } from './customer-intent'
import { finalizeOutbound } from './finalize-reply'
import { mustHandOff } from './handoff-message'
import { inboundHandling } from './inbound-kind'
import { isDraftKnowledge, knowledgeQuery } from './knowledge-filter'
import { detectOptOutIntent } from './opt-out'
import type { ChatMessage } from './types'

const snap = fixtureSnapshot()
const item = (id: number) => snap.items.find((i) => i.id === id)!
const list = (...ids: number[]) => ids.map((id) => `${item(id).name} ${item(id).permalink}`).join('\n')
const plan = (...turns: string[]) => planConversation(turns, { designs: snap.designs })
const chat = (...turns: string[]): ChatMessage[] => turns.map((content) => ({ role: 'user', content }))

function select(turns: string[], repliesBefore: string[], notify = false) {
  const p = plan(...turns)
  return { plan: p, ...selectFromCatalogue(snap.items, p, { customerTurns: turns, repliesBefore, notify }) }
}

describe('understanding shoppers', () => {
  it.each([
    [['qeen bedsheet grey'], 'queen'],
    [['मुझे किंग साइज बेडशीट चाहिए'], 'king'],
    [['My mattress is 153 x 203 cm, which size do I need?'], 'queen'],
  ])('reads the size in %j', (turns, size) => {
    expect(plan(...turns).sizeSlugs).toEqual([size])
  })

  it('reads budgets, price wishes and picks', () => {
    expect(extraBudget('between 80 and 120')).toEqual({ min: 80, max: 120 })
    expect(extraBudget('can you do $80?')?.max).toBe(80)
    expect(priceOrderOf('too expensive')).toBe('cheaper')
    expect(priceOrderOf('sasti wali')).toBe('low')
    expect(ordinalOf('I like the second one')).toBe(1)
    expect(ordinalOf('pehla wala accha hai')).toBe(0)
    expect(mattressSizeOf('183x203')).toBe('king')
  })

  it.each(['any discount code?', 'How long will it take?', 'I will think about it', 'not interested'])(
    'does not list products for "%s"',
    (turn) => expect(plan('queen bedsheet', turn).intent).toBe('none'),
  )

  it.each(['ok send me the link to pay', 'order kaise kare?', 'I want this'])('treats "%s" as buying', (turn) => {
    expect(plan('queen bedsheet', turn).intent).toBe('order')
  })

  it('treats a first "I want to buy a bedsheet" as browsing', () => {
    expect(plan('I want to buy a bedsheet').intent).toBe('search')
  })
})

describe('choosing products', () => {
  const shown = list(2, 11, 13)

  it('keeps later questions and the order on the product picked', () => {
    const turns = ['queen', 'I like the second one', 'is it cotton?']
    expect(select(turns, ['', shown, '']).items.map((i) => i.id)).toEqual([11])
    expect(select([...turns, 'order kaise kare?'], ['', shown, '', 'Yes.']).items.map((i) => i.id)).toEqual([11])
  })

  it('switches to another item from the same list', () => {
    const res = select(['queen', "I'll take the first one", 'actually make it the last one'], ['', shown, list(2)])
    expect(res.items.map((i) => i.id)).toEqual([13])
  })

  it('offers cheaper products after "too expensive"', () => {
    const res = select(['queen', 'too expensive'], ['', list(11)])
    expect(res.items.length).toBeGreaterThan(0)
    expect(res.items.every((i) => i.priceAmount! < 119)).toBe(true)
  })

  it('picks the cheaper of the products shown', () => {
    const res = select(['queen', 'the cheaper one'], ['', list(11, 2)])
    const low = [item(11), item(2)].sort((a, b) => a.priceAmount! - b.priceAmount!)[0]
    expect(res.items.map((i) => i.id)).toEqual([low.id])
  })

  it('sorts the cheapest first', () => {
    expect(select(['cheapest queen'], ['']).items[0].priceAmount).toBe(59)
  })

  it('does not guess a checkout item', () => {
    expect(select(['How do I order?'], ['']).items).toEqual([])
  })

  it('admits missing care and fit details', () => {
    const res = select(['queen', 'how do I wash it?'], ['', list(2)])
    expect(res.facts.join(' ')).toMatch(/no washing or care/)
    expect(res.answer).toMatch(/can't confirm/)
    expect(productSpecsFrom('', '<p>Machine wash cold.</p><p>Fits mattresses up to 40cm deep</p>')).toMatchObject({
      care: 'Machine wash cold.',
      fit: 'Fits mattresses up to 40cm deep',
    })
  })

  it('sends photos of the products just listed', () => {
    const res = select(['queen', 'photos please'], ['', shown])
    expect(res.plan.wantsPhotos).toBe(true)
    expect(res.items.map((i) => i.id)).toEqual([2, 11, 13])
  })

  it('gives reasons for a recommendation without a size', () => {
    expect(select(['what would you recommend for summer?'], ['']).facts.join(' ')).toMatch(/wants a recommendation/)
  })

  it('adds up a total from catalogue prices', () => {
    const res = select(['I need 2 queen and 1 king', 'What would the total be?'], ['', list(2, 6)])
    const sum = item(2).priceAmount! * 2 + item(6).priceAmount!
    expect(res.answer).toContain(`Total before shipping: $${sum}`)
  })

  it('says when goods are not sold', () => {
    expect(select(['Do you sell towels?'], ['']).answer).toMatch(/don't sell towels/)
  })

  it('signs up for the sold-out product', () => {
    const res = select(['Herbarium Bloom in queen', 'yes please'], ['', 'Sorry, it is out of stock.'], true)
    expect(res.answer).toContain('[[WAITLIST:14]]')
  })

  it('shows sizes on checkout choices', () => {
    expect(buildOrderReply([item(2), item(6)])).toContain('— Queen —')
  })
})

describe('handoff and opt-out', () => {
  it.each(['Can I speak to the owner?', 'connect me to customer service', 'My payment failed at checkout', 'I was charged twice for order 5532'])(
    'hands off "%s"',
    (turn) => expect(mustHandOff(chat(turn))).toBe(true),
  )
  it('hands off once the order number arrives', () => {
    expect(mustHandOff(chat('My order has not arrived'))).toBe(false)
    expect(mustHandOff(chat('My order has not arrived', '12345'))).toBe(true)
  })
  it('hands off when the customer accepts an offer of the team', () => {
    const offer: ChatMessage = { role: 'assistant', content: "I can't confirm that. Would you like me to connect you with our team?" }
    expect(mustHandOff([offer, ...chat('yes please')])).toBe(true)
    expect(mustHandOff([offer, ...chat('no thanks')])).toBe(false)
  })
  it('leaves ordinary shopping alone', () => {
    expect(asksForHuman('Are you a real person?')).toBe(false)
    expect(asksForHuman('something for one person')).toBe(false)
    expect(isComplaint('will it shrink?')).toBe(false)
    expect(isComplaint('I need to replace my old sheets')).toBe(false)
    expect(isComplaint('something that hides stains')).toBe(false)
    expect(isComplaint('looking for a faded blue look')).toBe(false)
    expect(mustHandOff(chat('I want to order something under 150', 'my other order has not arrived'))).toBe(false)
    expect(endsPurchase('changed my mind, show me blue')).toBe(false)
    expect(isComplaint('Can I return it if I change my mind?')).toBe(false)
    expect(isTracking('how long is delivery?')).toBe(false)
    expect(mustHandOff(chat('Do you have embroidered bedsheets?'))).toBe(false)
    expect(endsPurchase('I paid, what now?')).toBe(true)
  })
  it('recognises everyday opt-outs', () => {
    expect(detectOptOutIntent('Please stop sending me these messages')).toBe('opt_out')
    expect(detectOptOutIntent('stop showing me blue')).toBeNull()
  })
  it('handles messages the bot cannot read', () => {
    expect(inboundHandling('sticker', null).kind).toBe('ignore')
    expect(inboundHandling('audio', null).kind).toBe('unreadable')
    expect(inboundHandling('text', 'hi').kind).toBe('reply')
  })
})

describe('unsupported claims', () => {
  const store = { url: 'https://shop.example', summary: '', prices: [89, 155], designs: ['heritage motif'], notSold: ['rajai'] }
  const check = (text: string, latest = 'hello', approved = '') =>
    unsupportedClaim(text, { retrieval: { plan: plan(latest), items: [], facts: [], store }, approved, customer: latest, latest, history: '' })

  it.each([
    'Our premium sets are $169 each.',
    'Try the Velvet Luxe 7-Piece Set today.',
    'Would you like to see our rajais?',
    'You can pay with PayPal.',
    "We don't have any current promotions running.",
    'Delivery takes 3-5 business days.',
    "We'll email you your tracking details.",
    "I've passed this to our team.",
    'You can check out customer reviews at https://shop.example. Need help?',
    "We operate entirely online, so we don't have a physical walk-in shop.",
    "I can't confirm pickup as we are an online-only store.",
  ])('rejects "%s"', (text) => expect(check(text)).not.toBeNull())

  it('rejects invented care and fit advice', () => {
    expect(check('Use a gentle machine wash in cold water.', 'how do I wash it?')).not.toBeNull()
    expect(check('Yes, it will fit a 40cm mattress.', 'will it fit a 40cm mattress?')).not.toBeNull()
  })

  it('allows supported and honest answers', () => {
    expect(check('The Heritage Motif 7-Piece Set is $155.')).toBeNull()
    expect(check("I can't confirm whether we accept PayPal.")).toBeNull()
    expect(check('You can pay with PayPal.', 'paypal?', 'We accept PayPal.')).toBeNull()
    expect(check("Sorry, we don't stock rajai.")).toBeNull()
    expect(approvedInstructions('Never promise discounts. We ship Australia-wide.')).toBe('We ship Australia-wide.')
  })

  it('withholds draft knowledge', () => {
    expect(isDraftKnowledge('KB\nStatus: pilot reference; dynamic commercial facts pending approval.')).toBe(true)
    expect(isDraftKnowledge('Returns accepted within 30 days.')).toBe(false)
    expect(knowledgeQuery('How long will it take?')).toContain('delivery')
  })
})

describe('reply cleanup', () => {
  it('links the product the reply named', () => {
    const res = select(['queen'], [''])
    const target = res.items[res.items.length - 1]
    const out = guardProductReply({
      text: `I suggest ${target.design}.`,
      retrieval: { ...res, configured: true, excerpts: [], isKnownPermalink: snap.isKnownPermalink },
      previousAssistant: null,
      allowRetry: true,
    })
    expect(out.action === 'send' && out.text).toContain(target.permalink)
  })

  it('adds the size to each checkout choice', () => {
    const res = select(['queen', 'I want to buy this'], ['', list(2, 6)])
    const url = (id: number) => `${new URL(item(id).permalink).origin}/checkout/?add-to-cart=${id}`
    const out = guardProductReply({
      text: `${item(2).name}: ${url(2)}\n${item(6).name}: ${url(6)}`,
      retrieval: { ...res, items: [item(2), item(6)], configured: true, excerpts: [], isKnownPermalink: snap.isKnownPermalink },
      previousAssistant: null,
      allowRetry: true,
    })
    expect(out.action === 'send' && out.text).toContain(`Queen — ${url(2)}`)
  })

  it('keeps text-only replies intact', () => {
    const text = 'Here are some products from our store:\n• One\nI can look into this for you.'
    expect(finalizeOutbound({ text, retrieval: select(['hello'], ['']) }).text).toBe(text)
  })
})
