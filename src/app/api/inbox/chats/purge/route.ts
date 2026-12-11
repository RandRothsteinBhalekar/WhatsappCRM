import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import { isUuid } from '@/lib/api/v1/pagination'
import { purgeConversations } from '@/lib/inbox/purge-chats'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * Clear chat history. Contacts, tags and deals are kept.
 *
 *   GET  ?conversationId=<id>  dry run for one chat      (agent)
 *   GET  ?scope=account        dry run for every chat    (admin)
 *   POST { conversationId }    clear one chat            (agent)
 *   POST { scope: "account" }  clear every chat          (admin)
 *
 * Every query is scoped to the caller's account. A conversation id from
 * another account returns 404.
 */

type Target = { kind: 'one'; conversationId: string } | { kind: 'account' }

function parseTarget(input: { conversationId?: unknown; scope?: unknown }): Target | null {
  if (input.scope === 'account') return { kind: 'account' }
  if (typeof input.conversationId === 'string' && isUuid(input.conversationId)) {
    return { kind: 'one', conversationId: input.conversationId }
  }
  return null
}

async function handle(target: Target | null, dryRun: boolean): Promise<NextResponse> {
  if (!target) {
    return NextResponse.json({ error: t('common.invalidJson') }, { status: 400 })
  }

  let ctx
  try {
    ctx = await requireRole(target.kind === 'account' ? 'admin' : 'agent')
  } catch (err) {
    return toErrorResponse(err)
  }

  const db = supabaseAdmin()

  if (target.kind === 'one') {
    const { data, error } = await db
      .from('conversations')
      .select('id')
      .eq('id', target.conversationId)
      .eq('account_id', ctx.accountId)
      .maybeSingle()
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    if (!data) return NextResponse.json({ error: t('common.notFound') }, { status: 404 })
  }

  try {
    const result = await purgeConversations(db, {
      accountId: ctx.accountId,
      conversationIds: target.kind === 'one' ? [target.conversationId] : undefined,
      dryRun,
    })
    return NextResponse.json(result)
  } catch (err) {
    console.error('[inbox/chats/purge] failed:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Could not clear chats' },
      { status: 500 },
    )
  }
}

export async function GET(request: Request) {
  const url = new URL(request.url)
  const target = parseTarget({
    conversationId: url.searchParams.get('conversationId') ?? undefined,
    scope: url.searchParams.get('scope') ?? undefined,
  })
  return handle(target, true)
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: t('common.invalidJson') }, { status: 400 })
  }
  return handle(parseTarget(body as { conversationId?: unknown; scope?: unknown }), false)
}
