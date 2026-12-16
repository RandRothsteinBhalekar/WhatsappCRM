import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  clients: [] as Array<{ ended: boolean }>,
}))

vi.mock('@/lib/auth/session', () => ({
  getSession: vi.fn(async () => ({ user: { id: 'user-1' } })),
}))

vi.mock('@/lib/db/sb-compat', () => ({
  createDbClient: () => ({
    from: () => {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        maybeSingle: () => Promise.resolve({ data: { account_id: 'acc-1' }, error: null }),
      }
      return builder
    },
  }),
}))

// postgres.js rejects the in-flight UNLISTEN once client.end() destroys the
// socket; this fake reproduces that the way production does.
vi.mock('postgres', () => ({
  default: vi.fn(() => {
    const state = { ended: false }
    h.clients.push(state)
    return {
      listen: vi.fn(async () => ({
        unlisten: () =>
          Promise.reject(
            Object.assign(new Error('write CONNECTION_DESTROYED db:5432'), {
              code: 'CONNECTION_DESTROYED',
            }),
          ),
      })),
      end: vi.fn(async () => {
        state.ended = true
      }),
    }
  }),
}))

import { GET } from './route'

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

describe('GET /api/realtime', () => {
  const rejections: unknown[] = []
  const onRejection = (reason: unknown) => rejections.push(reason)

  beforeEach(() => {
    process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test'
    rejections.length = 0
    h.clients.length = 0
    process.on('unhandledRejection', onRejection)
  })

  afterEach(() => {
    process.off('unhandledRejection', onRejection)
  })

  it('closes streams without leaking CONNECTION_DESTROYED rejections', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await GET()
      expect(res.headers.get('Content-Type')).toBe('text/event-stream')
      const reader = res.body!.getReader()
      await tick()
      await reader.cancel()
    }
    await tick()

    expect(h.clients).toHaveLength(10)
    expect(h.clients.every((c) => c.ended)).toBe(true)
    expect(rejections).toEqual([])
  })

  it('stops the heartbeat when the client disconnects', async () => {
    const clearSpy = vi.spyOn(globalThis, 'clearInterval')
    const res = await GET()
    const reader = res.body!.getReader()
    await tick()
    await reader.cancel()

    expect(clearSpy).toHaveBeenCalledTimes(1)
    clearSpy.mockRestore()
  })
})
