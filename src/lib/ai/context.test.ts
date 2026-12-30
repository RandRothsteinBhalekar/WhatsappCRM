import { describe, it, expect, vi } from 'vitest'
import { buildConversationContext } from './context'

describe('buildConversationContext', () => {
  it('starts fresh after a long gap', async () => {
    const row = (content_text: string, created_at: string) => ({ sender_type: 'customer', content_type: 'text', content_text, created_at })
    const chain: Record<string, unknown> = {}
    for (const k of ['select', 'eq', 'in', 'order']) chain[k] = () => chain
    chain.limit = async () => ({
      data: [row('king?', '2026-12-30T10:01:00Z'), row('hi', '2026-12-30T10:00:00Z'), row('my order is late', '2026-11-01T10:00:00Z')],
      error: null,
    })
    const messages = await buildConversationContext({ from: () => chain } as never, 'c')
    expect(messages.map((m) => m.content)).toEqual(['hi', 'king?'])
  })

  it('includes audio/image rows that have text', async () => {
    // Query returns newest-first (created_at desc); helper reverses to chronological.
    const limit = vi.fn().mockResolvedValue({
      data: [
        {
          sender_type: 'bot',
          content_type: 'text',
          content_text: 'Which set?',
        },
        {
          sender_type: 'customer',
          content_type: 'audio',
          content_text: 'Queen price?',
        },
        {
          sender_type: 'customer',
          content_type: 'image',
          content_text: null,
        },
      ],
      error: null,
    })
    const order = vi.fn(() => ({ limit }))
    const inFilter = vi.fn(() => ({ order }))
    const eq = vi.fn(() => ({ in: inFilter }))
    const select = vi.fn(() => ({ eq }))
    const db = { from: vi.fn(() => ({ select })) }

    const messages = await buildConversationContext(db as never, 'conv-1', 20)
    expect(messages).toEqual([
      { role: 'user', content: 'Queen price?' },
      { role: 'assistant', content: 'Which set?' },
    ])
    expect(inFilter).toHaveBeenCalledWith('content_type', [
      'text',
      'audio',
      'image',
      'interactive',
    ])
  })

  it('remembers Buy now button messages and skips other interactive ones', async () => {
    const url = 'https://shop.example/checkout/?add-to-cart=10'
    const limit = vi.fn().mockResolvedValue({
      data: [
        { id: 'm-3', sender_type: 'customer', content_type: 'text', content_text: 'In king?', reply_to_message_id: 'm-2' },
        {
          id: 'm-2',
          sender_type: 'bot',
          content_type: 'interactive',
          content_text: 'Tap Buy now.',
          interactive_payload: { kind: 'cta_url', body: 'Tap Buy now.', display_text: 'Buy now', url },
        },
        {
          id: 'm-1',
          sender_type: 'bot',
          content_type: 'interactive',
          content_text: 'Pick one',
          interactive_payload: { kind: 'buttons', body: 'Pick one', buttons: [] },
        },
      ],
      error: null,
    })
    const chain = { select: () => chain, eq: () => chain, in: () => chain, order: () => ({ limit }) }
    const messages = await buildConversationContext({ from: () => chain } as never, 'conv-1', 20)
    expect(messages).toEqual([
      { role: 'assistant', content: `Tap Buy now.\n[Buy now button: ${url}]` },
      { role: 'user', content: `[Customer replied to: "${url} Tap Buy now."]\nIn king?` },
    ])
  })

  it('tells the model which product a swipe-reply quotes', async () => {
    const limit = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'm-2',
          sender_type: 'customer',
          content_type: 'text',
          content_text: 'In similar pattern do you have lavender color?',
          reply_to_message_id: 'm-1',
        },
        {
          id: 'm-1',
          sender_type: 'bot',
          content_type: 'image',
          content_text: 'Spring Vines 5-Piece Bedsheet Set – Ivory Bloom',
          reply_to_message_id: null,
        },
      ],
      error: null,
    })
    const order = vi.fn(() => ({ limit }))
    const inFilter = vi.fn(() => ({ order }))
    const eq = vi.fn(() => ({ in: inFilter }))
    const select = vi.fn(() => ({ eq }))
    const db = { from: vi.fn(() => ({ select })) }

    const messages = await buildConversationContext(db as never, 'conv-1', 20)
    expect(messages).toEqual([
      { role: 'assistant', content: 'Spring Vines 5-Piece Bedsheet Set – Ivory Bloom' },
      {
        role: 'user',
        content:
          '[Customer replied to: "Spring Vines 5-Piece Bedsheet Set – Ivory Bloom"]\nIn similar pattern do you have lavender color?',
      },
    ])
    // The parent was already in the window, so no extra lookup.
    expect(db.from).toHaveBeenCalledTimes(1)
  })

  it('looks up a quoted parent that is older than the fetched window', async () => {
    const limit = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'm-9',
          sender_type: 'customer',
          content_type: 'text',
          content_text: 'In similar pattern do you have lavender color?',
          reply_to_message_id: 'm-1',
        },
      ],
      error: null,
    })
    const order = vi.fn(() => ({ limit }))
    const inFilter = vi.fn(() => ({ order }))
    const eq = vi.fn(() => ({ in: inFilter }))
    const select = vi.fn(() => ({ eq }))

    const parentIn = vi.fn().mockResolvedValue({
      data: [{ id: 'm-1', content_text: 'Spring Vines 5-Piece Bedsheet Set – Ivory Bloom' }],
      error: null,
    })
    const parentEq = vi.fn(() => ({ in: parentIn }))
    const parentSelect = vi.fn(() => ({ eq: parentEq }))

    const db = {
      from: vi
        .fn()
        .mockReturnValueOnce({ select })
        .mockReturnValueOnce({ select: parentSelect }),
    }

    const messages = await buildConversationContext(db as never, 'conv-1', 20)
    expect(parentIn).toHaveBeenCalledWith('id', ['m-1'])
    expect(parentEq).toHaveBeenCalledWith('conversation_id', 'conv-1')
    expect(messages[0].content).toBe(
      '[Customer replied to: "Spring Vines 5-Piece Bedsheet Set – Ivory Bloom"]\nIn similar pattern do you have lavender color?',
    )
  })

  it('still builds the context when the quoted lookup fails', async () => {
    const limit = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'm-9',
          sender_type: 'customer',
          content_type: 'text',
          content_text: 'What about lavender?',
          reply_to_message_id: 'm-1',
        },
      ],
      error: null,
    })
    const order = vi.fn(() => ({ limit }))
    const inFilter = vi.fn(() => ({ order }))
    const eq = vi.fn(() => ({ in: inFilter }))
    const select = vi.fn(() => ({ eq }))
    const parentIn = vi.fn().mockResolvedValue({ data: null, error: { message: 'boom' } })
    const parentSelect = vi.fn(() => ({ eq: vi.fn(() => ({ in: parentIn })) }))
    const db = {
      from: vi.fn().mockReturnValueOnce({ select }).mockReturnValueOnce({ select: parentSelect }),
    }

    const messages = await buildConversationContext(db as never, 'conv-1', 20)
    expect(messages).toEqual([{ role: 'user', content: 'What about lavender?' }])
  })
})
