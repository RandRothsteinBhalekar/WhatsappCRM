import { describe, expect, it, vi } from 'vitest'
import { RERANK_PROMPT, parseRerankAnswer, pickFromContactSheet } from './visual-rerank'
import type { AiConfig } from './types'

const photo = Buffer.from('photo')
const sheet = Buffer.from('sheet')

function openAiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai_compatible',
    model: 'vision-test',
    apiKey: 'k',
    baseUrl: 'https://api.example.test/v1',
    ...overrides,
  } as AiConfig
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('parseRerankAnswer', () => {
  it('reads the tile numbers in order', () => {
    expect(parseRerankAnswer('Match: 4, 7', 12)).toEqual([4, 7])
    expect(parseRerankAnswer('Match: 3', 12)).toEqual([3])
    expect(parseRerankAnswer('match: 2,2,5', 12)).toEqual([2, 5])
  })

  it('reads an explicit no-match answer as an empty list', () => {
    expect(parseRerankAnswer('Match: none', 12)).toEqual([])
    expect(parseRerankAnswer('Match: None.', 12)).toEqual([])
  })

  it('drops numbers outside the sheet and caps at three picks', () => {
    expect(parseRerankAnswer('Match: 99, 2', 12)).toEqual([2])
    expect(parseRerankAnswer('Match: 1, 2, 3, 4, 5', 12)).toEqual([1, 2, 3])
  })

  it('returns null for an unusable answer', () => {
    expect(parseRerankAnswer('I think tile 3 looks right', 12)).toBeNull()
    expect(parseRerankAnswer('Match: 99', 12)).toBeNull()
    expect(parseRerankAnswer('', 12)).toBeNull()
    expect(parseRerankAnswer(null, 12)).toBeNull()
  })

  it('keeps the prompt asking for the exact answer form', () => {
    expect(RERANK_PROMPT).toContain('Match: <numbers separated by commas>')
    expect(RERANK_PROMPT).toContain('Match: none')
  })
})

describe('pickFromContactSheet', () => {
  it('sends the photo and the sheet as two images and reads the pick', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { choices: [{ message: { content: 'Match: 2' } }] }),
    )
    const result = await pickFromContactSheet({
      config: openAiConfig(),
      photoJpeg: photo,
      sheetJpeg: sheet,
      tileCount: 5,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result).toEqual({ picks: [2] })
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    const body = JSON.parse(String(init.body))
    const parts = body.messages[0].content as { type: string }[]
    expect(parts.filter((p) => p.type === 'image_url')).toHaveLength(2)
    expect(body.temperature).toBe(0)
  })

  it('returns null on a rate limit so the caller falls back', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchImpl = vi.fn(async () => new Response('slow down', { status: 429 }))
    const result = await pickFromContactSheet({
      config: openAiConfig(),
      photoJpeg: photo,
      sheetJpeg: sheet,
      tileCount: 5,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result).toBeNull()
    warn.mockRestore()
  })

  it('returns null for an unreadable answer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { choices: [{ message: { content: 'not sure' } }] }),
    )
    const result = await pickFromContactSheet({
      config: openAiConfig(),
      photoJpeg: photo,
      sheetJpeg: sheet,
      tileCount: 5,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result).toBeNull()
    warn.mockRestore()
  })

  it('skips Anthropic entirely (no image input in this codebase)', async () => {
    const fetchImpl = vi.fn()
    const result = await pickFromContactSheet({
      config: openAiConfig({ provider: 'anthropic' } as Partial<AiConfig>),
      photoJpeg: photo,
      sheetJpeg: sheet,
      tileCount: 5,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('reads a Gemini answer', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { candidates: [{ content: { parts: [{ text: 'Match: 1' }] } }] }),
    )
    const result = await pickFromContactSheet({
      config: openAiConfig({ provider: 'gemini', model: 'gemini-test' } as Partial<AiConfig>),
      photoJpeg: photo,
      sheetJpeg: sheet,
      tileCount: 3,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })
    expect(result).toEqual({ picks: [1] })
  })
})
