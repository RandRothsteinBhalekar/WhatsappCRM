import { describe, it, expect } from 'vitest'
import { openAiEndpointFromConfig } from './openai-key'

describe('openAiEndpointFromConfig', () => {
  it('uses native OpenAI chat key', () => {
    expect(
      openAiEndpointFromConfig({
        provider: 'openai',
        apiKey: 'sk-x',
        baseUrl: null,
        embeddingsApiKey: null,
      }),
    ).toEqual({ apiKey: 'sk-x', baseUrl: 'https://api.openai.com/v1' })
  })

  it('falls back to embeddings key for Anthropic', () => {
    expect(
      openAiEndpointFromConfig({
        provider: 'anthropic',
        apiKey: 'sk-ant',
        baseUrl: null,
        embeddingsApiKey: 'sk-embed',
      }),
    ).toEqual({ apiKey: 'sk-embed', baseUrl: 'https://api.openai.com/v1' })
  })

  it('returns null when Anthropic has no embeddings key', () => {
    expect(
      openAiEndpointFromConfig({
        provider: 'anthropic',
        apiKey: 'sk-ant',
        baseUrl: null,
        embeddingsApiKey: null,
      }),
    ).toBeNull()
  })
})
