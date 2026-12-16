import { describe, expect, it, vi } from 'vitest'
import { LiveKeyPool, classifyGeminiResponse } from './live-key-pool'

const quota = (quotaId: string, retryDelay = '33s') => ({
  error: {
    code: 429,
    status: 'RESOURCE_EXHAUSTED',
    message:
      'You exceeded your current quota, please check your plan and billing details.\n* Quota exceeded for metric: generate_content_free_tier_requests, limit: 250\nPlease retry in 33.1s.',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: [{ quotaId, quotaMetric: 'generate_content_free_tier_requests' }],
      },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay },
    ],
  },
})

describe('classifyGeminiResponse', () => {
  it('treats a 2xx as ok', () => {
    expect(classifyGeminiResponse(200, null)).toEqual({ kind: 'ok' })
  })

  it('treats the daily free-tier quota as exhausted', () => {
    const verdict = classifyGeminiResponse(
      429,
      quota('GenerateRequestsPerDayPerProjectPerModel-FreeTier'),
    )
    expect(verdict.kind).toBe('exhausted')
  })

  it('waits out a per-minute limit using RetryInfo', () => {
    const verdict = classifyGeminiResponse(
      429,
      quota('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', '12s'),
    )
    expect(verdict).toMatchObject({ kind: 'transient', waitMs: 12_000 })
  })

  it('treats a zero quota as exhausted', () => {
    const verdict = classifyGeminiResponse(429, {
      error: { code: 429, message: 'Quota exceeded for metric: x, limit: 0, model: gemini-2.5-flash' },
    })
    expect(verdict.kind).toBe('exhausted')
  })

  it('treats an invalid key as exhausted', () => {
    const verdict = classifyGeminiResponse(400, {
      error: {
        code: 400,
        message: 'API key not valid. Please pass a valid API key.',
        details: [{ reason: 'API_KEY_INVALID' }],
      },
    })
    expect(verdict.kind).toBe('exhausted')
    expect(classifyGeminiResponse(403, null).kind).toBe('exhausted')
  })

  it('treats a 5xx as transient', () => {
    expect(classifyGeminiResponse(503, { error: { message: 'overloaded' } }).kind).toBe('transient')
  })
})

describe('LiveKeyPool', () => {
  it('parses GEMINI_API_KEYS and rotates in order until none are left', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pool = LiveKeyPool.fromEnv(' a , b,,c ')!
    expect(pool.size).toBe(3)
    expect(pool.activeKey).toBe('a')
    expect(pool.activeLabel).toBe('Token1')
    expect(pool.rotate('quota')).toBe(true)
    expect(pool.activeLabel).toBe('Token2')
    expect(pool.rotate('quota')).toBe(true)
    expect(pool.rotate('quota')).toBe(false)
    expect(pool.exhausted).toBe(true)
    expect(pool.switches).toHaveLength(3)
    warn.mockRestore()
  })

  it('returns null when no keys are configured', () => {
    expect(LiveKeyPool.fromEnv('')).toBeNull()
    expect(LiveKeyPool.fromEnv(undefined)).toBeNull()
  })
})
