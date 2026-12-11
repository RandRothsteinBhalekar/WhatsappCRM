import { describe, it, expect } from 'vitest'
import {
  VISION_PROMPT,
  describeProductImage,
  formatPhotoAttributes,
  parsePhotoAttributes,
} from './vision-describe'
import type { AiConfig } from './types'

const base: AiConfig = {
  provider: 'anthropic',
  model: 'claude',
  baseUrl: null,
  apiKey: 'sk-ant',
  systemPrompt: null,
  isActive: true,
  autoReplyEnabled: true,
  autoReplyMaxPerConversation: 3,
  handoffAgentId: null,
  embeddingsApiKey: null,
}

describe('VISION_PROMPT', () => {
  it('asks for labelled Type, Colour, Pattern and optional Title lines', () => {
    expect(VISION_PROMPT).toMatch(/Type:/i)
    expect(VISION_PROMPT).toMatch(/Colour:/i)
    expect(VISION_PROMPT).toMatch(/Pattern:/i)
    expect(VISION_PROMPT).toMatch(/Title:/i)
    expect(VISION_PROMPT).toMatch(/ground colour of the cloth only/i)
    expect(VISION_PROMPT).toMatch(/omit any field that is not visible/i)
  })
})

describe('parsePhotoAttributes', () => {
  it('reads newline- or semicolon-separated fields and ignores empty placeholders', () => {
    const parsed = parsePhotoAttributes(
      'Type: bedsheet set\nColour: grey-green\nPattern: white damask\nTitle: None',
    )
    expect(parsed).toEqual({
      type: 'bedsheet set',
      color: 'grey-green',
      pattern: 'white damask',
      title: null,
    })
    expect(formatPhotoAttributes(parsed)).toBe(
      'Type: bedsheet set; Colour: grey-green; Pattern: white damask',
    )
  })

  it('handles semicolon-separated storage format with a visible title', () => {
    const parsed = parsePhotoAttributes(
      'Title: 100% Cotton King Quilt Cover / Herbarium Bloom; Type: quilt cover set; Color: maroon; Pattern: white botanical',
    )
    expect(parsed).toEqual({
      title: '100% Cotton King Quilt Cover / Herbarium Bloom',
      type: 'quilt cover set',
      color: 'maroon',
      pattern: 'white botanical',
    })
  })
})

describe('describeProductImage', () => {
  it('returns null for Anthropic (no vision path in this codebase)', async () => {
    const result = await describeProductImage({
      config: base,
      mediaUrl: 'https://cdn.example/p.jpg',
      mimeType: 'image/jpeg',
    })
    expect(result).toBeNull()
  })
})
