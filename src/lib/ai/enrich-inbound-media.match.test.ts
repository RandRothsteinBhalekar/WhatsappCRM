import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  describeProductImage: vi.fn(),
  loadAccountCatalogue: vi.fn(),
  matchCataloguePhoto: vi.fn(),
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./openai-key', () => ({ loadOpenAiEndpoint: vi.fn() }))
vi.mock('./transcribe', () => ({ transcribeAudio: vi.fn() }))
vi.mock('./vision-describe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./vision-describe')>()
  return { ...actual, describeProductImage: h.describeProductImage }
})
vi.mock('./photo-match', () => ({ matchCataloguePhoto: h.matchCataloguePhoto }))
vi.mock('@/lib/woocommerce/retrieve-products', () => ({
  loadAccountCatalogue: h.loadAccountCatalogue,
}))

import { enrichInboundMediaText } from './enrich-inbound-media'

const SAGE = 'Heritage Motif 7-Piece Set – Sage Green'
const STONE = 'Heritage Motif 7-Piece Set – Stone Grey'

function input(contentText: string | null) {
  return {
    db: {} as never,
    accountId: 'a1',
    contentType: 'image',
    contentText,
    mediaUrl: '/api/media/chat-media/a/x.jpg',
    mediaType: 'image/jpeg',
    metaMediaId: 'mid',
    accessToken: 'tok',
  }
}

describe('enrichInboundMediaText with a live catalogue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.loadAiConfig.mockResolvedValue({ provider: 'openai', model: 'gpt', apiKey: 'sk' })
    h.loadAccountCatalogue.mockResolvedValue({ configured: true, snapshot: { storeUrl: 'x', items: [], designs: [] } })
  })

  it('adds the visual match line after the description', async () => {
    h.matchCataloguePhoto.mockResolvedValue({
      description: 'Colour: grey; Pattern: white damask',
      matches: [{ name: SAGE }, { name: STONE }],
    })

    const text = await enrichInboundMediaText(input('Do you have this in queen'))

    expect(text).toContain('Customer sent a product photo. Caption: Do you have this in queen')
    expect(text).toContain('[Photo looks like: Colour: grey; Pattern: white damask]')
    expect(text).toContain(`[Closest catalogue match: ${SAGE} | ${STONE}]`)
    expect(h.describeProductImage).not.toHaveBeenCalled()
  })

  it('keeps the text unchanged apart from the new line when nothing matches visually', async () => {
    h.matchCataloguePhoto.mockResolvedValue({ description: 'Colour: grey', matches: [] })

    const text = await enrichInboundMediaText(input(null))

    expect(text).toBe('Customer sent a product photo. [Photo looks like: Colour: grey]')
  })

  it('still gives the match line when the description is missing', async () => {
    h.matchCataloguePhoto.mockResolvedValue({ description: null, matches: [{ name: SAGE }] })

    const text = await enrichInboundMediaText(input('queen please'))

    expect(text).toContain('Customer sent a product photo. Caption: queen please')
    expect(text).not.toContain('[Photo looks like')
    expect(text).toContain(`[Closest catalogue match: ${SAGE}]`)
  })

  it('falls back to the photo text when there is no description and no match', async () => {
    h.matchCataloguePhoto.mockResolvedValue({ description: null, matches: [] })

    const text = await enrichInboundMediaText(input('Need queen'))

    expect(text).toContain('Customer sent a product photo')
    expect(text).toContain('Need queen')
    expect(text).not.toContain('[Closest catalogue match')
  })

  it('uses plain describe when no catalogue is configured', async () => {
    h.loadAccountCatalogue.mockResolvedValue({ configured: false, snapshot: null })
    h.describeProductImage.mockResolvedValue('Colour: grey')

    const text = await enrichInboundMediaText(input(null))

    expect(h.matchCataloguePhoto).not.toHaveBeenCalled()
    expect(h.describeProductImage).toHaveBeenCalled()
    expect(text).toBe('Customer sent a product photo. [Photo looks like: Colour: grey]')
  })
})
