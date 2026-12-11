import { afterEach, describe, expect, it } from 'vitest'
import {
  clearConversationQueues,
  ConversationQueueTimeoutError,
  runExclusive,
} from './conversation-queue'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

afterEach(() => {
  clearConversationQueues()
})

describe('runExclusive', () => {
  it('serializes two calls on the same conversation id', async () => {
    const order: string[] = []
    const first = runExclusive('c1', async () => {
      order.push('a-start')
      await sleep(40)
      order.push('a-end')
      return 1
    })
    const second = runExclusive('c1', async () => {
      order.push('b-start')
      return 2
    })
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2])
    expect(order).toEqual(['a-start', 'a-end', 'b-start'])
  })

  it('allows parallel work on different conversation ids', async () => {
    let bothRunning = false
    let aRunning = false
    const a = runExclusive('c-a', async () => {
      aRunning = true
      await sleep(30)
      aRunning = false
    })
    const b = runExclusive('c-b', async () => {
      if (aRunning) bothRunning = true
      await sleep(10)
    })
    await Promise.all([a, b])
    expect(bothRunning).toBe(true)
  })

  it('times out waiting for a stuck previous turn', async () => {
    void runExclusive('stuck', async () => {
      await sleep(200)
    })
    await expect(
      runExclusive('stuck', async () => 'never', { maxWaitMs: 20 }),
    ).rejects.toBeInstanceOf(ConversationQueueTimeoutError)
  })
})
