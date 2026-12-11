import { describe, it, expect } from 'vitest'
import {
  buildSystemPrompt,
  MAX_IMAGE_PRODUCTS,
  parseImageProductIds,
  parseWaitlistProductIds,
} from './defaults'

describe('parseWaitlistProductIds', () => {
  it('extracts and strips waitlist sentinels', () => {
    const { text, productIds } = parseWaitlistProductIds(
      'Sure! [[WAITLIST:4263]] We will notify you.',
    )
    expect(productIds).toEqual([4263])
    expect(text).toBe('Sure! We will notify you.')
    expect(text).not.toContain('WAITLIST')
  })

  it('dedupes multiple ids', () => {
    const { productIds } = parseWaitlistProductIds(
      '[[WAITLIST:1]] [[WAITLIST:1]] [[WAITLIST:2]]',
    )
    expect(productIds).toEqual([1, 2])
  })

  it('returns empty when none present', () => {
    expect(parseWaitlistProductIds('Hello')).toEqual({
      text: 'Hello',
      productIds: [],
    })
  })
})

describe('parseImageProductIds', () => {
  it('extracts and strips image sentinels', () => {
    const { text, productIds } = parseImageProductIds(
      'Here you go [[IMAGE:42]] and the link.',
    )
    expect(productIds).toEqual([42])
    expect(text).toBe('Here you go and the link.')
    expect(text).not.toContain('IMAGE')
  })

  it('dedupes and caps at MAX_IMAGE_PRODUCTS', () => {
    const { productIds } = parseImageProductIds(
      '[[IMAGE:1]] [[IMAGE:1]] [[IMAGE:2]] [[IMAGE:3]] [[IMAGE:4]] [[IMAGE:5]]',
    )
    expect(productIds).toEqual([1, 2, 3].slice(0, MAX_IMAGE_PRODUCTS))
    expect(productIds).toHaveLength(MAX_IMAGE_PRODUCTS)
  })

  it('returns empty when none present', () => {
    expect(parseImageProductIds('Hello')).toEqual({
      text: 'Hello',
      productIds: [],
    })
  })
})

describe('buildSystemPrompt — waitlist + photo guidance', () => {
  it('mentions waitlist, photo matching, and image sending in auto_reply mode', () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      products: ['id:1 | Foo | Out of stock | https://x/p/1'],
    })
    expect(prompt).toContain('WAITLIST')
    expect(prompt).toContain('Product photos')
    expect(prompt).toContain('Never say you cannot see')
    expect(prompt).toContain('[[IMAGE:')
    expect(prompt).toContain('Never say you cannot send, share, or attach images')
  })
})

