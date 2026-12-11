import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { purgeIdleChatsForAllAccounts } from '@/lib/inbox/purge-chats'

/**
 * Clear chats that have been idle longer than each account's
 * `chat_retention_days` (default 90). Contacts are never deleted.
 *
 * Auth: `x-cron-secret` must match `AUTOMATION_CRON_SECRET`, the same
 * secret as the other cron routes.
 *
 * `?dryRun=1` reports what would be cleared and deletes nothing.
 *
 * Suggested schedule: once a day.
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  const supplied = request.headers.get('x-cron-secret') ?? ''
  const suppliedBuf = Buffer.from(supplied)
  const expectedBuf = Buffer.from(expected)
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const dryRun = new URL(request.url).searchParams.get('dryRun') === '1'

  try {
    const accounts = await purgeIdleChatsForAllAccounts(supabaseAdmin(), { dryRun })
    return NextResponse.json({ dryRun, accounts })
  } catch (err) {
    console.error('[inbox/chats/retention-cron] failed:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'retention cron failed' },
      { status: 500 },
    )
  }
}
