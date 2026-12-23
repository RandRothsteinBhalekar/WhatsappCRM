import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sendCtaUrlMessage } from './meta-api'

let captured: Record<string, unknown> | null = null

function okFetch() {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    captured = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null
    return {
      ok: true,
      json: async () => ({ messages: [{ id: 'wamid.CTA' }] }),
    } as Response
  })
}

describe('sendCtaUrlMessage', () => {
  beforeEach(() => {
    captured = null
    vi.stubGlobal('fetch', okFetch())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('posts a cta_url interactive payload that opens checkout', async () => {
    const result = await sendCtaUrlMessage({
      phoneNumberId: 'pn',
      accessToken: 'tok',
      to: '61400000000',
      bodyText: 'Checkout Olive Grove',
      displayText: 'Buy now',
      url: 'https://shop.example/checkout/?add-to-cart=10',
    })
    expect(result.messageId).toBe('wamid.CTA')
    expect(captured).toMatchObject({
      type: 'interactive',
      interactive: {
        type: 'cta_url',
        action: {
          name: 'cta_url',
          parameters: {
            display_text: 'Buy now',
            url: 'https://shop.example/checkout/?add-to-cart=10',
          },
        },
      },
    })
  })
})
