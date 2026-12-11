import { describe, expect, it } from 'vitest'
import { handoffCustomerMessage } from './handoff-message'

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
})
