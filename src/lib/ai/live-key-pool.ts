/**
 * Test-only Gemini key rotation for the live suite (`npm run test:live`).
 * The app itself never imports this: production uses the single key saved
 * in Settings -> AI.
 *
 * Keys come from GEMINI_API_KEYS (comma-separated, tried in order). When the
 * active key runs out of quota or is rejected, the runner moves to the next.
 * Gemini quotas are per Google project, so keys from one project share it.
 */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'

export type ProbeVerdict =
  | { kind: 'ok' }
  | { kind: 'exhausted'; reason: string }
  | { kind: 'transient'; reason: string; waitMs: number | null }

interface GeminiErrorBody {
  error?: {
    code?: number
    message?: string
    status?: string
    details?: {
      '@type'?: string
      retryDelay?: string
      reason?: string
      violations?: { quotaId?: string; quotaMetric?: string }[]
    }[]
  }
}

/** "33s" / "1.5s" -> ms. */
function parseDelay(value: string | undefined): number | null {
  const match = value?.match(/^(\d+(?:\.\d+)?)s$/)
  return match ? Math.ceil(Number(match[1]) * 1000) : null
}

/**
 * Classify a Gemini HTTP response. Daily quota, a zero quota and a rejected
 * key are permanent for this key; a per-minute limit or a 5xx clears by
 * waiting.
 */
export function classifyGeminiResponse(status: number, body: GeminiErrorBody | null): ProbeVerdict {
  if (status >= 200 && status < 300) return { kind: 'ok' }
  const error = body?.error
  const message = error?.message ?? ''
  const details = error?.details ?? []
  const quotaIds = details.flatMap((d) => (d.violations ?? []).map((v) => v.quotaId ?? ''))
  const reasons = details.map((d) => d.reason ?? '')
  const summary = `HTTP ${status}${error?.status ? ` ${error.status}` : ''}: ${message.split('\n')[0]}`.trim()

  if (status === 401 || status === 403 || reasons.includes('API_KEY_INVALID') || /api key not valid/i.test(message)) {
    return { kind: 'exhausted', reason: `key rejected (${summary})` }
  }
  if (status === 429) {
    if (quotaIds.some((id) => /PerDay/i.test(id)) || /\blimit:\s*0\b/.test(message)) {
      return { kind: 'exhausted', reason: `daily quota used up (${summary})` }
    }
    const retryDelay = details.map((d) => parseDelay(d.retryDelay)).find((ms) => ms != null) ?? null
    const fromMessage = message.match(/retry in\s+(\d+(?:\.\d+)?)\s*s\b/i)
    const waitMs = retryDelay ?? (fromMessage ? Math.ceil(Number(fromMessage[1]) * 1000) : null)
    return { kind: 'transient', reason: `rate limited (${summary})`, waitMs }
  }
  if (status >= 500) return { kind: 'transient', reason: summary, waitMs: null }
  return { kind: 'transient', reason: summary, waitMs: null }
}

export class LiveKeyPool {
  private index = 0
  readonly switches: string[] = []

  constructor(private readonly keys: string[]) {
    if (keys.length === 0) throw new Error('LiveKeyPool needs at least one key')
  }

  /** Null when GEMINI_API_KEYS is unset or empty. */
  static fromEnv(value = process.env.GEMINI_API_KEYS): LiveKeyPool | null {
    const keys = (value ?? '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean)
    return keys.length > 0 ? new LiveKeyPool(keys) : null
  }

  get size(): number {
    return this.keys.length
  }

  get activeKey(): string {
    return this.keys[this.index]
  }

  /** "Token1".."TokenN", matching how the keys were handed over. */
  get activeLabel(): string {
    return `Token${this.index + 1}`
  }

  get exhausted(): boolean {
    return this.index >= this.keys.length
  }

  /** Move past the active key. False when no key is left. */
  rotate(reason: string): boolean {
    const from = this.activeLabel
    this.index += 1
    const note = this.exhausted
      ? `${from} unusable (${reason}); no keys left`
      : `${from} unusable (${reason}); switching to ${this.activeLabel}`
    this.switches.push(note)
    console.warn(`[live-key-pool] ${note}`)
    return !this.exhausted
  }

  /** One tiny request with the active key, to learn why a call failed. */
  async probe(model: string): Promise<ProbeVerdict> {
    let res: Response
    try {
      res = await fetch(`${GEMINI_BASE}/${encodeURIComponent(model.trim())}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.activeKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
          generationConfig: { maxOutputTokens: 8 },
        }),
        signal: AbortSignal.timeout(30_000),
      })
    } catch (err) {
      return { kind: 'transient', reason: `network: ${(err as Error).message}`, waitMs: null }
    }
    const body = res.ok ? null : ((await res.json().catch(() => null)) as GeminiErrorBody | null)
    return classifyGeminiResponse(res.status, body)
  }
}
