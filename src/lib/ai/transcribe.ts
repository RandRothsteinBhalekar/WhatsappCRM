import type { OpenAiCompatibleEndpoint } from './openai-key'
import { aiRequestTimeoutMs } from './defaults'
import { loadInboundMediaBytes } from './load-inbound-media-bytes'

export interface TranscribeAudioArgs {
  endpoint: OpenAiCompatibleEndpoint
  /** Mirrored public URL or Meta CDN / proxy path. */
  mediaUrl: string | null
  mimeType?: string | null
  /** Meta media id — used when the mirror URL is unavailable. */
  metaMediaId?: string | null
  accessToken?: string | null
  timeoutMs?: number
  /** Injected in tests. */
  fetchImpl?: typeof fetch
}

/**
 * Whisper model id for an OpenAI-compatible `/audio/transcriptions` host.
 * Groq rejects OpenAI's `whisper-1` (404); it wants `whisper-large-v3*`.
 */
export function whisperModelForBaseUrl(baseUrl: string): string {
  if (/groq\.com/i.test(baseUrl)) return 'whisper-large-v3-turbo'
  return 'whisper-1'
}

/**
 * Transcribe an inbound voice note via OpenAI Whisper
 * (`POST /v1/audio/transcriptions`). Returns null on any failure so the
 * webhook can continue without AI.
 */
export async function transcribeAudio(
  args: TranscribeAudioArgs,
): Promise<string | null> {
  const fetchImpl = args.fetchImpl ?? fetch
  try {
    const loaded = await loadInboundMediaBytes({
      mediaUrl: args.mediaUrl,
      mimeType: args.mimeType,
      metaMediaId: args.metaMediaId,
      accessToken: args.accessToken,
      timeoutMs: args.timeoutMs,
      fetchImpl,
    })
    if (!loaded) return null

    const mime = loaded.mimeType || 'audio/ogg'
    const ext = mime.includes('mpeg') || mime.includes('mp3')
      ? 'mp3'
      : mime.includes('mp4') || mime.includes('m4a')
        ? 'm4a'
        : mime.includes('wav')
          ? 'wav'
          : 'ogg'
    // Strip MIME parameters for the File type — some gateways reject
    // `audio/ogg; codecs=opus` on the multipart part.
    const fileMime = mime.split(';')[0].trim() || 'audio/ogg'
    const file = new File([new Uint8Array(loaded.buffer)], `voice.${ext}`, { type: fileMime })

    const form = new FormData()
    form.append('file', file, file.name)
    form.append('model', whisperModelForBaseUrl(args.endpoint.baseUrl))

    const url = `${args.endpoint.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${args.endpoint.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(args.timeoutMs ?? aiRequestTimeoutMs()),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      console.warn(
        '[ai transcribe] provider error:',
        res.status,
        detail.slice(0, 200),
      )
      return null
    }
    const data = (await res.json().catch(() => null)) as { text?: string } | null
    const text = data?.text?.trim()
    return text || null
  } catch (err) {
    console.warn('[ai transcribe] failed:', err)
    return null
  }
}
