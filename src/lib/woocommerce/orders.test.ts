import { describe, expect, it } from 'vitest'
import { orderCountsAsBought, orderMatchesPhone } from './orders'

describe('orderCountsAsBought', () => {
  it('counts processing, completed, and on-hold as bought', () => {
    expect(orderCountsAsBought('processing')).toBe(true)
    expect(orderCountsAsBought('completed')).toBe(true)
    expect(orderCountsAsBought('on-hold')).toBe(true)
  })

  it('does not count pending or cancelled as bought', () => {
    expect(orderCountsAsBought('pending')).toBe(false)
    expect(orderCountsAsBought('cancelled')).toBe(false)
    expect(orderCountsAsBought('failed')).toBe(false)
  })
})

describe('orderMatchesPhone', () => {
  it('matches billing phone with trunk-zero variants', () => {
    expect(
      orderMatchesPhone({ billing: { phone: '0400 000 000' } }, '61400000000'),
    ).toBe(true)
  })

  it('matches shipping phone', () => {
    expect(
      orderMatchesPhone({ shipping: { phone: '+61 400 000 000' } }, '61400000000'),
    ).toBe(true)
  })

  it('rejects a different number', () => {
    expect(
      orderMatchesPhone({ billing: { phone: '61411111111' } }, '61400000000'),
    ).toBe(false)
  })
})
