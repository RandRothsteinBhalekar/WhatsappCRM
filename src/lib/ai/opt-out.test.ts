import { describe, expect, it } from 'vitest'
import { detectOptOutIntent } from './opt-out'

describe('detectOptOutIntent', () => {
  it('detects STOP and unsubscribe as opt-out', () => {
    expect(detectOptOutIntent('STOP')).toBe('opt_out')
    expect(detectOptOutIntent('unsubscribe')).toBe('opt_out')
    expect(detectOptOutIntent("don't contact me")).toBe('opt_out')
    expect(detectOptOutIntent('messages band karo')).toBe('opt_out')
  })

  it('detects START as opt-in', () => {
    expect(detectOptOutIntent('START')).toBe('opt_in')
    expect(detectOptOutIntent('subscribe')).toBe('opt_in')
  })

  it('detects deletion requests', () => {
    expect(detectOptOutIntent('Please delete my data')).toBe('delete_data')
    expect(detectOptOutIntent('forget me')).toBe('delete_data')
  })

  it('ignores product talk that happens to contain stop', () => {
    expect(detectOptOutIntent('stop showing me blue quilts')).toBeNull()
    expect(detectOptOutIntent('Show me king size please')).toBeNull()
  })
})
