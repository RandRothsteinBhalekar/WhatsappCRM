import { describe, expect, it } from 'vitest'
import { asksForTeamOnly, handoffCustomerMessage, mustHandOff } from './handoff-message'

describe('handoffCustomerMessage', () => {
  it('wording for an explicit human request', () => {
    const msg = handoffCustomerMessage('model', [
      { role: 'user', content: 'I want to talk to a person' },
    ])
    expect(msg.toLowerCase()).toMatch(/team|someone/)
  })

  it('wording for a complaint', () => {
    const msg = handoffCustomerMessage('complaint', [
      { role: 'user', content: 'My sheet arrived torn' },
    ])
    expect(msg.toLowerCase()).toMatch(/sorry|team/)
  })

  it('wording for a privacy deletion request', () => {
    const msg = handoffCustomerMessage('privacy', [
      { role: 'user', content: 'Please delete my data' },
    ])
    expect(msg.toLowerCase()).toMatch(/privacy/)
  })

  it('does not say "Of course!" when the bot hands off a question it could not answer', () => {
    const msg = handoffCustomerMessage('model', [{ role: 'user', content: 'any with stars or animals?' }])
    expect(msg).not.toMatch(/of course/i)
    expect(msg).toMatch(/passed this to our team/i)
  })

  it('wording for bulk and custom orders', () => {
    for (const content of [
      'I run an Airbnb and need 20 queen sheet sets, any bulk price?',
      'Do you make custom size sheets for a round bed?',
      'Wholesale pricing for 50 queen sets?',
    ]) {
      expect(handoffCustomerMessage('model', [{ role: 'user', content }])).toMatch(
        /bulk and custom orders are handled by our team/i,
      )
    }
  })
})

describe('mustHandOff', () => {
  const ask = (content: string) => mustHandOff([{ role: 'user', content }])

  it('pauses for a person, a bulk order, or a complaint that is ready', () => {
    expect(ask('I want to talk to a person')).toBe(true)
    expect(ask('mujhe kisi insaan se baat karni hai')).toBe(true)
    expect(ask('wholesale price for 40 sets')).toBe(true)
    expect(ask('colour nikal gaya, order 1044')).toBe(true)
    expect(ask('This is the third time I am asking for my refund')).toBe(true)
  })

  it('does not pause a product question or a policy detail the bot can decline', () => {
    expect(ask('queen floral under 90, gift wrap and COD, Perth by Friday?')).toBe(false)
    expect(ask('Do you do cash on delivery?')).toBe(false)
    expect(ask('How long does delivery take to Melbourne 3000?')).toBe(false)
    expect(ask('colour nikal gaya after one wash')).toBe(false)
  })
})

describe('asksForTeamOnly', () => {
  it('spots bulk, trade and custom-made requests only', () => {
    const ask = (content: string) => asksForTeamOnly([{ role: 'user', content }])
    expect(ask('any bulk discount for 30 sets?')).toBe(true)
    expect(ask('can you do a custom-made king sheet?')).toBe(true)
    expect(ask('made to measure fitted sheet please')).toBe(true)
    expect(ask('Queen quilt cover in blue')).toBe(false)
    expect(ask('I am a returning customer, show me comforters')).toBe(false)
  })
})
