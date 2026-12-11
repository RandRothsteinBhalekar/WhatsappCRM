/**
 * In-process per-conversation mutex for auto-reply.
 *
 * A second inbound on the same thread waits until the first reply's text
 * and photos are persisted, so its context includes every photo that was
 * just sent (avoids re-sending the same images).
 *
 * Single-process only — matches the current Node server / in-memory rate
 * limiter. Multi-instance deploys would need a database lock.
 */

const tails = new Map<string, Promise<void>>()

export class ConversationQueueTimeoutError extends Error {
  constructor(conversationId: string, maxWaitMs: number) {
    super(`conversation-queue timeout after ${maxWaitMs}ms for ${conversationId}`)
    this.name = 'ConversationQueueTimeoutError'
  }
}

/**
 * Run `fn` exclusively for `conversationId`. Callers that arrive while
 * another turn is in flight wait (up to `maxWaitMs`) for it to finish.
 */
export async function runExclusive<T>(
  conversationId: string,
  fn: () => Promise<T>,
  opts: { maxWaitMs?: number } = {},
): Promise<T> {
  const maxWaitMs = opts.maxWaitMs ?? 60_000
  const prev = tails.get(conversationId) ?? Promise.resolve()

  let release!: () => void
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  tails.set(conversationId, done)

  let timedOut = false
  await Promise.race([
    prev,
    new Promise<void>((resolve) => {
      setTimeout(() => {
        timedOut = true
        resolve()
      }, maxWaitMs)
    }),
  ])

  if (timedOut) {
    // Keep ordering: only free the next waiter after the in-flight turn ends.
    void prev.finally(() => release())
    throw new ConversationQueueTimeoutError(conversationId, maxWaitMs)
  }

  try {
    return await fn()
  } finally {
    release()
    // Drop the map entry when we are still the tail so idle conversations
    // do not retain promises forever.
    if (tails.get(conversationId) === done) tails.delete(conversationId)
  }
}

/** Test hook: forget queued tails. */
export function clearConversationQueues(): void {
  tails.clear()
}
