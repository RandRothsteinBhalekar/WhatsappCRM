import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@/lib/db/supabase-types'

const h = vi.hoisted(() => ({ engineSendText: vi.fn() }))

vi.mock('@/lib/flows/meta-send', () => ({ engineSendText: h.engineSendText }))

import { canAdvanceMessageStatus } from './message-status'
import { recoverFailedImageCaption } from './media-failure-fallback'

type Row = Record<string, unknown>

/** Equality-filter stand-in for the reads the recovery makes. */
function fakeDb(tables: Record<string, Row[]>) {
  function query(table: string) {
    const filters: ((row: Row) => boolean)[] = []
    const matching = () => (tables[table] ?? []).filter((row) => filters.every((f) => f(row)))
    const builder = {
      select() {
        return builder
      },
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value)
        return builder
      },
      maybeSingle() {
        return Promise.resolve({ data: matching()[0] ?? null, error: null })
      },
    }
    return builder
  }
  return { from: query } as unknown as SupabaseClient
}

const CAPTION =
  'Olive Grove Comforter – Meadow Green\nStandard — $129.00 AUD\nhttps://bajajhomeandliving.com.au/product/olive-grove-comforter-meadow-green/'

function tables(overrides: Partial<Record<string, Row[]>> = {}): Record<string, Row[]> {
  return {
    messages: [
      {
        id: 'm-img',
        conversation_id: 'c1',
        sender_type: 'bot',
        content_type: 'image',
        content_text: CAPTION,
        ai_generated: true,
      },
    ],
    conversations: [{ id: 'c1', account_id: 'acc-1', contact_id: 'ct-1' }],
    whatsapp_config: [{ account_id: 'acc-1', user_id: 'u-1' }],
    ...overrides,
  }
}

beforeEach(() => {
  h.engineSendText.mockReset()
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'm-text' })
})

describe('recoverFailedImageCaption', () => {
  it('sends the caption as an AI text once when Meta could not fetch the photo', async () => {
    const result = await recoverFailedImageCaption(fakeDb(tables()), 'acc-1', {
      messageRowId: 'm-img',
      failureCode: 131053,
    })
    expect(result).toBe('sent')
    expect(h.engineSendText).toHaveBeenCalledTimes(1)
    expect(h.engineSendText).toHaveBeenCalledWith({
      accountId: 'acc-1',
      userId: 'u-1',
      conversationId: 'c1',
      contactId: 'ct-1',
      text: CAPTION,
      aiGenerated: true,
    })
  })

  it('does nothing for a different failure code', async () => {
    const result = await recoverFailedImageCaption(fakeDb(tables()), 'acc-1', {
      messageRowId: 'm-img',
      failureCode: 131047,
    })
    expect(result).toBe('skipped')
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('does nothing when there is no failure code', async () => {
    const result = await recoverFailedImageCaption(fakeDb(tables()), 'acc-1', {
      messageRowId: 'm-img',
      failureCode: null,
    })
    expect(result).toBe('skipped')
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('does nothing for an inbox image sent by an agent', async () => {
    const result = await recoverFailedImageCaption(
      fakeDb(
        tables({
          messages: [
            { id: 'm-img', conversation_id: 'c1', sender_type: 'agent', content_type: 'image', content_text: CAPTION, ai_generated: false },
          ],
        }),
      ),
      'acc-1',
      { messageRowId: 'm-img', failureCode: 131053 },
    )
    expect(result).toBe('skipped')
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('does nothing for a flow image (bot, but not AI-generated)', async () => {
    const result = await recoverFailedImageCaption(
      fakeDb(
        tables({
          messages: [
            { id: 'm-img', conversation_id: 'c1', sender_type: 'bot', content_type: 'image', content_text: CAPTION, ai_generated: false },
          ],
        }),
      ),
      'acc-1',
      { messageRowId: 'm-img', failureCode: 131053 },
    )
    expect(result).toBe('skipped')
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('does nothing for an AI image whose caption has no link', async () => {
    const result = await recoverFailedImageCaption(
      fakeDb(
        tables({
          messages: [
            { id: 'm-img', conversation_id: 'c1', sender_type: 'bot', content_type: 'image', content_text: 'Blush Elegance', ai_generated: true },
          ],
        }),
      ),
      'acc-1',
      { messageRowId: 'm-img', failureCode: 131053 },
    )
    expect(result).toBe('skipped')
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('does nothing when the conversation belongs to another account', async () => {
    const result = await recoverFailedImageCaption(
      fakeDb(tables({ conversations: [{ id: 'c1', account_id: 'acc-2', contact_id: 'ct-1' }] })),
      'acc-1',
      { messageRowId: 'm-img', failureCode: 131053 },
    )
    expect(result).toBe('skipped')
    expect(h.engineSendText).not.toHaveBeenCalled()
  })

  it('reports failed, without throwing, when the text send errors', async () => {
    h.engineSendText.mockRejectedValueOnce(new Error('Meta down'))
    const result = await recoverFailedImageCaption(fakeDb(tables()), 'acc-1', {
      messageRowId: 'm-img',
      failureCode: 131053,
    })
    expect(result).toBe('failed')
  })

  it('a repeat failed callback cannot move a failed row again, so it is not recovered twice', () => {
    expect(canAdvanceMessageStatus('failed', 'failed')).toBe(false)
  })
})
