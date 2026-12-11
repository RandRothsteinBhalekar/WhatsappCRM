/**
 * Vision pick: the configured vision model looks at the customer photo
 * and a numbered contact sheet of candidate products, and names the tiles
 * that show the same fabric design and ground colour.
 *
 * Returns null when the pick could not be made (no vision support, HTTP
 * error, rate limit, timeout, unreadable answer). Callers then name no
 * product: similarity alone is not reliable enough to name one.
 */
import sharp from 'sharp'
import { aiRequestTimeoutMs } from './defaults'
import { normalizeOpenAiCompatibleBaseUrl } from './providers/openai-compatible'
import type { AiConfig } from './types'

export const RERANK_PROMPT =
  'Image 1 is a customer photo of bedding fabric. Image 2 is a contact sheet of numbered product tiles; ' +
  'each tile has a red number badge in its top-left corner. ' +
  'Find the tiles that show the same fabric design as image 1: the same motif shape and layout, and the same ground colour. ' +
  'Ignore lighting, zoom, the room, the bed, and the camera angle. ' +
  'A tile with the same motif but a different ground colour is NOT a match. ' +
  'Answer on one line, with up to 3 tile numbers, best first, in exactly this form:\n' +
  'Match: <numbers separated by commas>\n' +
  'If no tile shows this design, answer exactly:\n' +
  'Match: none'

/** Longest side of the customer photo sent for the pick. */
const PHOTO_MAX_SIDE = 768
const MAX_PICKS = 3

/** Reads `Match: 4, 7` / `Match: none`. Null when the answer has no usable form. */
export function parseRerankAnswer(text: string | null | undefined, maxTile: number): number[] | null {
  if (!text) return null
  const match = /match\s*[:\-]\s*(none\b|[\d\s,;]+)/i.exec(text)
  if (!match) return null
  const body = match[1].trim()
  if (/^none\b/i.test(body)) return []
  const numbers = [...body.matchAll(/\d+/g)]
    .map((m) => Number(m[0]))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= maxTile)
  const unique = [...new Set(numbers)].slice(0, MAX_PICKS)
  return unique.length > 0 ? unique : null
}

/** Customer photo resized for the pick. */
export async function photoForPick(bytes: Buffer): Promise<Buffer> {
  return sharp(bytes, { failOn: 'none' })
    .rotate()
    .resize(PHOTO_MAX_SIDE, PHOTO_MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer()
}

export interface PickArgs {
  config: AiConfig
  photoJpeg: Buffer
  sheetJpeg: Buffer
  tileCount: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface PickResult {
  /** Tile numbers, best first. Empty when the model said none. */
  picks: number[]
}

export async function pickFromContactSheet(args: PickArgs): Promise<PickResult | null> {
  try {
    if (args.config.provider === 'anthropic') return null
    const text =
      args.config.provider === 'gemini'
        ? await askGemini(args)
        : await askOpenAi(args)
    const picks = parseRerankAnswer(text, args.tileCount)
    if (picks === null) {
      console.warn('[ai visual pick] unreadable answer:', text?.slice(0, 200) ?? '(empty)')
      return null
    }
    return { picks }
  } catch (err) {
    console.warn('[ai visual pick] failed:', err instanceof Error ? err.message : err)
    return null
  }
}

function dataUrl(buffer: Buffer, mimeType = 'image/jpeg'): string {
  return `data:${mimeType};base64,${buffer.toString('base64')}`
}

async function askOpenAi(args: PickArgs): Promise<string | null> {
  const fetchImpl = args.fetchImpl ?? fetch
  const endpoint =
    args.config.provider === 'openai_compatible' && args.config.baseUrl
      ? normalizeOpenAiCompatibleBaseUrl(args.config.baseUrl)
      : 'https://api.openai.com/v1/chat/completions'
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${args.config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: args.config.model,
      temperature: 0,
      max_completion_tokens: 40,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: RERANK_PROMPT },
            { type: 'image_url', image_url: { url: dataUrl(args.photoJpeg) } },
            { type: 'image_url', image_url: { url: dataUrl(args.sheetJpeg) } },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(args.timeoutMs ?? aiRequestTimeoutMs()),
  })
  if (!res.ok) {
    console.warn('[ai visual pick] OpenAI-compatible error:', res.status)
    return null
  }
  const data = (await res.json().catch(() => null)) as {
    choices?: { message?: { content?: string } }[]
  } | null
  return data?.choices?.[0]?.message?.content?.trim() || null
}

async function askGemini(args: PickArgs): Promise<string | null> {
  const fetchImpl = args.fetchImpl ?? fetch
  const modelId = args.config.model.trim()
  if (!modelId) return null
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${encodeURIComponent(modelId)}:generateContent`
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': args.config.apiKey,
    },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            { text: RERANK_PROMPT },
            { inlineData: { mimeType: 'image/jpeg', data: args.photoJpeg.toString('base64') } },
            { inlineData: { mimeType: 'image/jpeg', data: args.sheetJpeg.toString('base64') } },
          ],
        },
      ],
      generationConfig: { maxOutputTokens: 40, temperature: 0 },
    }),
    signal: AbortSignal.timeout(args.timeoutMs ?? aiRequestTimeoutMs()),
  })
  if (!res.ok) {
    console.warn('[ai visual pick] Gemini error:', res.status)
    return null
  }
  const data = (await res.json().catch(() => null)) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[]
  } | null
  return (
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? '')
      .join('')
      .trim() || null
  )
}
