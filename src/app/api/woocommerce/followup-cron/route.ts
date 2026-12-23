import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { processAllFollowups } from '@/lib/woocommerce/purchase-followup'

/**
 * Send next-day purchase follow-ups for due `purchase_followups` rows.
 * Auth: `x-cron-secret` must match `AUTOMATION_CRON_SECRET`.
 *
 * Suggested schedule: every 15–30 minutes.
 * Add `?dryRun=1` to count due rows without sending WhatsApp messages.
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
    const dryRun = new URL(request.url).searchParams.get('dryRun') === '1'
    const result = await processAllFollowups(supabaseAdmin(), { dryRun })
    return NextResponse.json({ ...result, dryRun })
  } catch (err) {
    console.error('[followup-cron] failed:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'follow-up cron failed' },
      { status: 500 },
    )
  }
}
