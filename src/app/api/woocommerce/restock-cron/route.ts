import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { processAllRestockQueues } from '@/lib/woocommerce/restock'

/**
 * Poll WooCommerce stock for open `stock_waitlist` rows and notify
 * contacts when items are back. Auth: `x-cron-secret` must match
 * `AUTOMATION_CRON_SECRET` (same secret as automations/flows crons).
 *
 * Suggested schedule: every 15–30 minutes.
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

  try {
    const result = await processAllRestockQueues(supabaseAdmin())
    return NextResponse.json(result)
  } catch (err) {
    console.error('[restock-cron] failed:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'restock cron failed' },
      { status: 500 },
    )
  }
}
