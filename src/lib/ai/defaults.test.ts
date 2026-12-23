import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  AUTO_REPLY_MAX_PER_CONVERSATION_LIMIT,
  buildSystemPrompt,
  HANDOFF_SENTINEL,
} from './defaults'

describe('auto-reply cap', () => {
  it('matches the database check in the cap migration', () => {
    const sql = readFileSync(
      'supabase/migrations/069_ai_reply_max_cap.sql',
      'utf8',
    )
    expect(sql).toContain(
      `BETWEEN 1 AND ${AUTO_REPLY_MAX_PER_CONVERSATION_LIMIT}`,
    )
    expect(AUTO_REPLY_MAX_PER_CONVERSATION_LIMIT).toBeGreaterThan(20)
  })
})

describe('buildSystemPrompt', () => {
  it('includes a live product catalogue block with permalinks guidance', () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      products: [
        'Heritage Motif | Size: King | $155.00 AUD | In stock | https://example.com/p/1',
      ],
    })
    expect(prompt).toContain('Live product catalogue')
    expect(prompt).toContain('permalink')
    expect(prompt).toContain('MUST include')
    expect(prompt).toContain('cannot share product links')
    expect(prompt).toContain('Heritage Motif')
    expect(prompt).toContain(HANDOFF_SENTINEL)
    expect(prompt).toContain('ONE short intro line')
    expect(prompt).toContain('Never output bracketed placeholders')
  })

  it('treats knowledge base samples as tone guidance only', () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      knowledge: ['Sample: Queen 6-piece is $120. [QUEEN 6-PIECE LINK]'],
    })
    expect(prompt).toContain('TONE GUIDANCE ONLY')
    expect(prompt).toContain('Sample: Queen 6-piece is $120')
  })

  it('does not let a sample "Of course!" confirm an unoffered service', () => {
    const prompt = buildSystemPrompt({ userPrompt: null, mode: 'auto_reply' })
    expect(prompt).toMatch(/Never say yes to a service the knowledge base does not clearly offer \(gift wrapping/)
    expect(prompt).toContain('a sample reply that starts "Of course!" is not that confirmation')
    expect(prompt).toContain('Do not hand off just because one detail is missing')
    expect(prompt).toContain("Say you can't confirm that part")
  })

  it('hands off a product ask when the catalogue is empty', () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      products: [],
    })
    expect(prompt).not.toContain('Live product catalogue —')
    expect(prompt).toContain('unable to share links')
    expect(prompt).toContain(HANDOFF_SENTINEL)
  })

  it('keeps knowledge and products as separate blocks', () => {
    const prompt = buildSystemPrompt({
      userPrompt: 'Be warm.',
      mode: 'draft',
      products: ['Product A | https://example.com/a'],
      knowledge: ['Returns within 30 days.'],
    })
    expect(prompt).toContain('Live product catalogue')
    expect(prompt).toContain('Knowledge base')
    expect(prompt).toContain('Product A')
    expect(prompt).toContain('Returns within 30 days.')
  })

  it('tells an order reply not to hand off and to use the checkout link', () => {
    const prompt = buildSystemPrompt({
      userPrompt: null,
      mode: 'auto_reply',
      products: ['Olive Grove Comforter | $129.00 AUD'],
      catalogueFacts: [
        'The customer wants to place an order.',
        'Checkout link, with the item already added: https://shop.example/checkout/?add-to-cart=10.',
      ],
    })
    expect(prompt).toContain('a handoff is wrong when the customer wants to buy')
    expect(prompt).toContain('https://shop.example/checkout/?add-to-cart=10')
    expect(prompt).toContain('Do not hand off')
  })
})
