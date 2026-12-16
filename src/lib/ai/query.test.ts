import { describe, it, expect } from 'vitest'
import {
  asksToBeNotified,
  lastBotTurnProductUrls,
  latestUserMessage,
  previousAssistantMessage,
  recentCustomerTurns,
} from './query'

describe('asksToBeNotified', () => {
  const user = (content: string) => ({ role: 'user' as const, content })
  const bot = (content: string) => ({ role: 'assistant' as const, content })

  it('is true when the customer asks to hear about a restock', () => {
    expect(asksToBeNotified([user('please notify me when it is back')])).toBe(true)
    expect(asksToBeNotified([user('let me know when it is back in stock')])).toBe(true)
    expect(asksToBeNotified([user('can you put me on the waitlist?')])).toBe(true)
    expect(asksToBeNotified([user('jab available ho bata dena')])).toBe(true)
  })

  it('is true for a yes after the bot offered to let them know', () => {
    expect(
      asksToBeNotified([
        user('I want the Midnight Garden comforter'),
        bot("It's out of stock. Would you like me to let you know when it's back in stock?"),
        user('Yes please'),
      ]),
    ).toBe(true)
  })

  it('is false when the customer only asks for the product', () => {
    expect(asksToBeNotified([user('I want the Midnight Garden comforter')])).toBe(false)
    expect(asksToBeNotified([user('let me know the price')])).toBe(false)
    expect(asksToBeNotified([bot('Here is the King size:'), user('yes')])).toBe(false)
  })
})

describe('lastBotTurnProductUrls', () => {
  it('returns the product links the bot sent since the previous customer turn', () => {
    expect(
      lastBotTurnProductUrls([
        { role: 'user', content: 'Do you have comforters?' },
        { role: 'assistant', content: 'Here is one: https://shop.example/product/a-1/' },
        { role: 'user', content: 'Show me pink quilt covers' },
        { role: 'assistant', content: 'Try https://shop.example/product/b-2/. Or https://shop.example/product/c-3/' },
        { role: 'user', content: 'same colour but different pattern' },
      ]),
    ).toEqual(['https://shop.example/product/b-2/', 'https://shop.example/product/c-3/'])
  })

  it('stops at the previous customer turn, not earlier bot replies', () => {
    expect(
      lastBotTurnProductUrls([
        { role: 'assistant', content: 'Old https://shop.example/product/old-1/' },
        { role: 'user', content: 'hi' },
        { role: 'user', content: 'this in king?' },
      ]),
    ).toEqual([])
  })

  it('returns an empty list when there is no bot turn yet', () => {
    expect(lastBotTurnProductUrls([{ role: 'user', content: 'Hi' }])).toEqual([])
    expect(lastBotTurnProductUrls([])).toEqual([])
  })
})

describe('latestUserMessage', () => {
  it('returns the most recent user turn', () => {
    expect(
      latestUserMessage([
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'latest' },
      ]),
    ).toBe('latest')
  })

  it('falls back to the last message when none are user', () => {
    expect(
      latestUserMessage([{ role: 'assistant', content: 'only assistant' }]),
    ).toBe('only assistant')
  })

  it('returns empty string for no messages', () => {
    expect(latestUserMessage([])).toBe('')
  })
})

describe('recentCustomerTurns', () => {
  it('keeps recent customer turns in order so an earlier product ask survives', () => {
    expect(
      recentCustomerTurns([
        { role: 'user', content: 'Give me bedspread under 100 dollars' },
        { role: 'user', content: 'Queen size, light pink color' },
        { role: 'assistant', content: 'One moment' },
        { role: 'user', content: 'give me link' },
      ]),
    ).toEqual([
      'Give me bedspread under 100 dollars',
      'Queen size, light pink color',
      'give me link',
    ])
  })
})

describe('recentCustomerTurns photo text', () => {
  it('keeps the vision sentence past the short caption limit', () => {
    const photo = `Customer sent a product photo. Caption: Can I get this quilt covers\n\n[Photo looks like: ${'burgundy botanical damask '.repeat(40)}]`
    expect(photo.length).toBeGreaterThan(300)
    const [turn] = recentCustomerTurns([{ role: 'user', content: photo }])
    expect(turn).toContain('burgundy botanical damask')
    expect(turn.length).toBeGreaterThan(300)
  })

  it('plans from an unanswered photo when the customer follows up with Hi', () => {
    const photo =
      'Customer sent a product photo. Caption: In this pattern do you have bed sheets\n\n[Photo looks like: Type: bedsheet set; Colour: grey-green; Pattern: white damask]'
    const turns = recentCustomerTurns([
      { role: 'assistant', content: 'Previous reply' },
      { role: 'user', content: photo },
      { role: 'user', content: 'Hi' },
      { role: 'user', content: 'Hi' },
    ])
    expect(turns).toEqual([photo])
  })
})

describe('recentCustomerTurns swipe-reply quote', () => {
  it('keeps the quote line when a long customer message is clipped', () => {
    const quote = '[Customer replied to: "Spring Vines 5-Piece Bedsheet Set – Ivory Bloom"]'
    const longText = `In similar pattern do you have lavender color? ${'please reply soon '.repeat(30)}`
    const [turn] = recentCustomerTurns([{ role: 'user', content: `${quote}\n${longText}` }])
    expect(turn.startsWith(quote)).toBe(true)
    expect(turn).toContain('lavender')
    expect(turn.length).toBeLessThanOrEqual(300)
  })
})

describe('previousAssistantMessage', () => {
  it('returns the latest assistant turn', () => {
    expect(
      previousAssistantMessage([
        { role: 'assistant', content: 'old' },
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'new' },
        { role: 'user', content: 'q2' },
      ]),
    ).toBe('new')
  })

  it('returns null when the bot has not replied yet', () => {
    expect(previousAssistantMessage([{ role: 'user', content: 'hi' }])).toBeNull()
  })
})
