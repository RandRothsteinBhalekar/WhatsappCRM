import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { whisperModelForBaseUrl } from './transcribe'

describe('whisperModelForBaseUrl', () => {
  it('uses Groq whisper models on groq hosts', () => {
    expect(whisperModelForBaseUrl('https://api.groq.com/openai/v1')).toBe(
      'whisper-large-v3-turbo',
    )
  })

  it('defaults to OpenAI whisper-1', () => {
    expect(whisperModelForBaseUrl('https://api.openai.com/v1')).toBe('whisper-1')
  })
})

describe('transcribeAudio', () => {
  let tmpRoot: string

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'wacrm-media-'))
    process.env.MEDIA_ROOT = tmpRoot
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.resetModules()
    delete process.env.MEDIA_ROOT
    await fs.rm(tmpRoot, { recursive: true, force: true })
  })

  it('reads local mirrored audio and posts to Whisper', async () => {
    const objectRel = path.join('chat-media', 'account-1', 'inbound', 'voice.ogg')
    const full = path.join(tmpRoot, objectRel)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, Buffer.from([1, 2, 3, 4]))

    const fetchImpl = vi.fn().mockResolvedValue(
      Response.json({ text: '  Queen price please  ' }),
    )

    const { transcribeAudio } = await import('./transcribe')
    const result = await transcribeAudio({
      endpoint: { apiKey: 'sk-x', baseUrl: 'https://api.openai.com/v1' },
      mediaUrl: '/api/media/chat-media/account-1/inbound/voice.ogg',
      mimeType: 'audio/ogg',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    expect(result).toBe('Queen price please')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(String(fetchImpl.mock.calls[0][0])).toContain('/audio/transcriptions')
    const body = fetchImpl.mock.calls[0][1]?.body as FormData
    expect(body.get('model')).toBe('whisper-1')
  })

  it('posts Groq whisper model when the endpoint is Groq', async () => {
    const objectRel = path.join('chat-media', 'account-1', 'inbound', 'voice.ogg')
    const full = path.join(tmpRoot, objectRel)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await fs.writeFile(full, Buffer.from([1, 2, 3, 4]))

    const fetchImpl = vi.fn().mockResolvedValue(Response.json({ text: 'hi' }))
    const { transcribeAudio } = await import('./transcribe')
    await transcribeAudio({
      endpoint: { apiKey: 'gsk-x', baseUrl: 'https://api.groq.com/openai/v1' },
      mediaUrl: '/api/media/chat-media/account-1/inbound/voice.ogg',
      mimeType: 'audio/ogg; codecs=opus',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })

    const body = fetchImpl.mock.calls[0][1]?.body as FormData
    expect(body.get('model')).toBe('whisper-large-v3-turbo')
  })

  it('returns null when media cannot be loaded', async () => {
    const { transcribeAudio } = await import('./transcribe')
    const result = await transcribeAudio({
      endpoint: { apiKey: 'sk-x', baseUrl: 'https://api.openai.com/v1' },
      mediaUrl: null,
      metaMediaId: null,
      accessToken: null,
    })
    expect(result).toBeNull()
  })
})
