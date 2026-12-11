import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  loadOpenAiEndpoint: vi.fn(),
  transcribeAudio: vi.fn(),
  describeProductImage: vi.fn(),
  loadAccountCatalogue: vi.fn(async () => ({ configured: false, snapshot: null })),
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('@/lib/woocommerce/retrieve-products', () => ({
  loadAccountCatalogue: h.loadAccountCatalogue,
}))
vi.mock('./openai-key', () => ({ loadOpenAiEndpoint: h.loadOpenAiEndpoint }))
vi.mock('./transcribe', () => ({ transcribeAudio: h.transcribeAudio }))
vi.mock('./vision-describe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./vision-describe')>()
  return {
    ...actual,
    describeProductImage: h.describeProductImage,
  }
})

import {
  VISION_ENRICH_TIMEOUT_MS,
  enrichInboundMediaText,
} from './enrich-inbound-media'

describe('enrichInboundMediaText', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uses a photo fallback when vision returns null', async () => {
    h.loadAiConfig.mockResolvedValue({
      provider: 'openai',
      model: 'gpt',
      apiKey: 'sk',
    })
    h.describeProductImage.mockResolvedValue(null)

    const text = await enrichInboundMediaText({
      db: {} as never,
      accountId: 'a1',
      contentType: 'image',
      contentText: 'Need queen',
      mediaUrl: '/api/media/chat-media/a/x.jpg',
      mediaType: 'image/jpeg',
      metaMediaId: 'mid',
      accessToken: 'tok',
    })

    expect(text).toContain('Customer sent a product photo')
    expect(text).toContain('Need queen')
    expect(text).not.toMatch(/cannot see/i)
    expect(h.describeProductImage).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: VISION_ENRICH_TIMEOUT_MS }),
    )
  })

  it('still leaves caption text when media_url is missing and vision fails', async () => {
    h.loadAiConfig.mockResolvedValue({
      provider: 'openai',
      model: 'gpt',
      apiKey: 'sk',
    })
    h.describeProductImage.mockResolvedValue(null)

    const text = await enrichInboundMediaText({
      db: {} as never,
      accountId: 'a1',
      contentType: 'image',
      contentText: 'Can I get this quilt covers',
      mediaUrl: null,
      mediaType: 'image/jpeg',
      metaMediaId: 'mid',
      accessToken: 'tok',
    })

    expect(text).toContain('Can I get this quilt covers')
    expect(text).toContain('Customer sent a product photo')
  })

  it('always runs vision even for long captions', async () => {
    h.loadAiConfig.mockResolvedValue({
      provider: 'openai',
      model: 'gpt',
      apiKey: 'sk',
    })
    h.describeProductImage.mockResolvedValue(
      'Yellow beige striped textured bedspread',
    )

    const caption = 'Want bedspread in this pattern queen size'
    expect(caption.length).toBeGreaterThanOrEqual(40)

    const text = await enrichInboundMediaText({
      db: {} as never,
      accountId: 'a1',
      contentType: 'image',
      contentText: caption,
      mediaUrl: '/api/media/chat-media/a/x.jpg',
      mediaType: 'image/jpeg',
      metaMediaId: 'mid',
      accessToken: 'tok',
    })

    expect(h.describeProductImage).toHaveBeenCalled()
    expect(text).toContain(caption)
    expect(text).toContain(
      '[Photo looks like: Yellow beige striped textured bedspread]',
    )
  })
})
