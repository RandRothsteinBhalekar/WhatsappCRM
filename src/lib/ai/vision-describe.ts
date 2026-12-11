import type { AiConfig } from './types'
import { aiRequestTimeoutMs } from './defaults'
import { normalizeOpenAiCompatibleBaseUrl } from './providers/openai-compatible'
import { loadInboundMediaBytes } from './load-inbound-media-bytes'

const VISION_PROMPT =
  'Describe this bedding / home-textiles product photo using labelled lines only. ' +
  'Output only the fields you can see:\n' +
  'Type: <quilt cover set | bedsheet set | comforter | fitted sheet | bedding set>\n' +
  'Colour: <ground colour of the cloth only, not the colour of the printed motif>\n' +
  'Pattern: <pattern style and motif colour, e.g. white damask, orange floral, botanical leaf, geometric grid>\n' +
  'Title: <only if a product title, breadcrumb, or heading is printed in the image — quote it exactly>\n' +
  'Omit any field that is not visible. Do not write "none", "not visible", or extra sentences. No preamble.'

export { VISION_PROMPT }

export interface PhotoAttributes {
  type: string | null
  color: string | null
  pattern: string | null
  title: string | null
}

const EMPTY_VALUE_RE =
  /^(?:none|n\/a|na|unknown|not\s+visible|not\s+shown|no\s+(?:title|heading|size|pattern|colour|color))/i

function cleanAttrValue(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.replace(/^\s*[-–—:]\s*/, '').replace(/\s+/g, ' ').trim()
  if (!trimmed || EMPTY_VALUE_RE.test(trimmed)) return null
  return trimmed
}

/**
 * Parse labelled `Type:`, `Colour:` / `Color:`, `Pattern:`, `Title:` fields
 * from a vision description (either newline-separated or `;`-separated).
 */
export function parsePhotoAttributes(text: string | null | undefined): PhotoAttributes {
  const empty: PhotoAttributes = { type: null, color: null, pattern: null, title: null }
  if (!text) return empty
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return empty

  const fieldRe =
    /(?:^|[\n;])\s*(type|colou?r|pattern|title)\s*[:\-–—]\s*([^\n;]+)/gi
  let match: RegExpExecArray | null
  while ((match = fieldRe.exec(normalized)) !== null) {
    const key = match[1].toLowerCase()
    const value = cleanAttrValue(match[2])
    if (!value) continue
    if (key === 'type' && !empty.type) empty.type = value
    else if ((key === 'colour' || key === 'color') && !empty.color) empty.color = value
    else if (key === 'pattern' && !empty.pattern) empty.pattern = value
    else if (key === 'title' && !empty.title) empty.title = value
  }
  return empty
}

/** Format parsed attributes into a single-line summary for `[Photo looks like: ...]`. */
export function formatPhotoAttributes(attrs: PhotoAttributes): string | null {
  const parts: string[] = []
  if (attrs.title) parts.push(`Title: ${attrs.title}`)
  if (attrs.type) parts.push(`Type: ${attrs.type}`)
  if (attrs.color) parts.push(`Colour: ${attrs.color}`)
  if (attrs.pattern) parts.push(`Pattern: ${attrs.pattern}`)
  return parts.length > 0 ? parts.join('; ') : null
}

export interface VisionDescribeArgs {
  config: AiConfig
  mediaUrl: string | null
  mimeType?: string | null
  metaMediaId?: string | null
  accessToken?: string | null
  timeoutMs?: number
  fetchImpl?: typeof fetch
  /** Bytes already downloaded by the caller; skips the second fetch. */
  image?: { buffer: Buffer; mimeType: string } | null
}

/**
 * Turn an inbound customer image into a short product-search description.
 * Supports OpenAI, OpenAI-compatible, and Gemini. Returns null for
 * Anthropic (text-only in this codebase) or on failure.
 */
export async function describeProductImage(
  args: VisionDescribeArgs,
): Promise<string | null> {
  try {
    if (args.config.provider === 'anthropic') return null

    const image = await loadImageDataUrl(args)
    if (!image) return null

    if (args.config.provider === 'gemini') {
      return describeWithGemini(args, image)
    }
    return describeWithOpenAi(args, image)
  } catch (err) {
    console.warn('[ai vision] failed:', err)
    return null
  }
}

async function describeWithOpenAi(
  args: VisionDescribeArgs,
  image: { dataUrl: string },
): Promise<string | null> {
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
      max_completion_tokens: 200,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: VISION_PROMPT },
            { type: 'image_url', image_url: { url: image.dataUrl } },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(args.timeoutMs ?? aiRequestTimeoutMs()),
  })
  if (!res.ok) {
    console.warn('[ai vision] OpenAI error:', res.status)
    return null
  }
  const data = (await res.json().catch(() => null)) as {
    choices?: { message?: { content?: string } }[]
  } | null
  const text = data?.choices?.[0]?.message?.content?.trim()
  return text || null
}

async function describeWithGemini(
  args: VisionDescribeArgs,
  image: { mimeType: string; base64: string },
): Promise<string | null> {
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
            { text: VISION_PROMPT },
            {
              inlineData: {
                mimeType: image.mimeType,
                data: image.base64,
              },
            },
          ],
        },
      ],
      generationConfig: {
        maxOutputTokens: 200,
        temperature: 0,
      },
    }),
    signal: AbortSignal.timeout(args.timeoutMs ?? aiRequestTimeoutMs()),
  })
  if (!res.ok) {
    console.warn('[ai vision] Gemini error:', res.status)
    return null
  }
  const data = (await res.json().catch(() => null)) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[]
  } | null
  const text = data?.candidates?.[0]?.content?.parts
    ?.map((p) => p.text ?? '')
    .join('')
    .trim()
  return text || null
}

async function loadImageDataUrl(
  args: VisionDescribeArgs,
): Promise<{ dataUrl: string; mimeType: string; base64: string } | null> {
  const loaded =
    args.image ??
    (await loadInboundMediaBytes({
      mediaUrl: args.mediaUrl,
      mimeType: args.mimeType ?? 'image/jpeg',
      metaMediaId: args.metaMediaId,
      accessToken: args.accessToken,
      timeoutMs: args.timeoutMs,
      fetchImpl: args.fetchImpl,
    }))
  if (!loaded || loaded.buffer.length === 0) return null
  const mimeType = loaded.mimeType.startsWith('image/')
    ? loaded.mimeType
    : 'image/jpeg'
  const base64 = loaded.buffer.toString('base64')
  return {
    mimeType,
    base64,
    dataUrl: `data:${mimeType};base64,${base64}`,
  }
}
