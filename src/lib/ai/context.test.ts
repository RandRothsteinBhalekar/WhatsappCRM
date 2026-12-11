import { describe, it, expect, vi } from 'vitest'
import { buildConversationContext } from './context'

describe('buildConversationContext', () => {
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
